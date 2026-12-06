use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use editor_core::{Project, ProjectRevision};

use crate::ProjectIoError;
use crate::codec::encode;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaveReceipt {
    pub path: PathBuf,
    pub revision: ProjectRevision,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SaveFault {
    None,
    BeforeReplace,
}

pub fn save_atomic(
    path: &Path,
    project: &Project,
    revision: ProjectRevision,
) -> Result<SaveReceipt, ProjectIoError> {
    save_atomic_with_fault(path, project, revision, SaveFault::None)
}

/// Atomically publish a new project without replacing an existing path.
/// Unlike Save, creation must fail on an existing destination, including
/// a file or directory created concurrently after UI validation.
pub fn save_new_atomic(
    path: &Path,
    project: &Project,
    revision: ProjectRevision,
) -> Result<SaveReceipt, ProjectIoError> {
    save_impl(path, project, revision, SaveFault::None, false)
}

pub(crate) fn save_atomic_with_fault(
    path: &Path,
    project: &Project,
    revision: ProjectRevision,
    fault: SaveFault,
) -> Result<SaveReceipt, ProjectIoError> {
    save_impl(path, project, revision, fault, true)
}

fn save_impl(
    path: &Path,
    project: &Project,
    revision: ProjectRevision,
    fault: SaveFault,
    overwrite: bool,
) -> Result<SaveReceipt, ProjectIoError> {
    let bytes = encode(project, revision)?;
    write_bytes(path, &bytes, fault, overwrite)?;
    Ok(SaveReceipt {
        path: path.to_path_buf(),
        revision,
    })
}

/// Persist application metadata with the same flushed atomic replacement as projects.
pub fn write_atomic_bytes(path: &Path, bytes: &[u8]) -> Result<(), ProjectIoError> {
    write_bytes(path, bytes, SaveFault::None, true)
}

/// Publish new metadata without overwriting any existing file.
pub fn write_new_atomic_bytes(path: &Path, bytes: &[u8]) -> Result<(), ProjectIoError> {
    write_bytes(path, bytes, SaveFault::None, false)
}

fn write_bytes(
    path: &Path,
    bytes: &[u8],
    fault: SaveFault,
    overwrite: bool,
) -> Result<(), ProjectIoError> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    if overwrite {
        std::fs::create_dir_all(parent)?;
    }

    let temp_path = unique_temp_path(path);
    // Do not clean up a path that we failed to acquire exclusively.
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)?;
    let write_result = (|| -> Result<(), ProjectIoError> {
        file.write_all(bytes)?;
        file.flush()?;
        file.sync_all()?;
        drop(file);

        if fault == SaveFault::BeforeReplace {
            return Err(ProjectIoError::InjectedBeforeReplace);
        }

        publish_path(&temp_path, path, overwrite)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = std::fs::remove_file(&temp_path);
    }
    write_result
}

fn unique_temp_path(path: &Path) -> PathBuf {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        // Bound the component, leaving room for the staging suffix even
        // at maximum PID/counter widths. UTF-8 bytes conservatively bound
        // both UTF-16 code units on Windows and bytes on Unix. A long
        // destination name cannot equal this short fallback staging name.
        .filter(|name| name.len() <= 200)
        .unwrap_or("project.vcut");
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    parent.join(format!(".{name}.tmp-{}-{counter}", std::process::id()))
}

/// Rename a file or directory on Windows without replacing an existing target.
/// No cross-volume copy is requested; the caller handles staging and recovery.
#[cfg(windows)]
pub fn rename_no_replace(from: &Path, to: &Path) -> Result<(), std::io::Error> {
    publish_path(from, to, false)
}

#[cfg(not(windows))]
pub fn rename_no_replace(_from: &Path, _to: &Path) -> Result<(), std::io::Error> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "Windows-only relocation",
    ))
}

#[cfg(windows)]
fn publish_wide_path(path: &Path) -> Result<Vec<u16>, std::io::Error> {
    use std::io::{Error, ErrorKind};
    use std::os::windows::ffi::OsStrExt;

    // Resolve relative paths before measuring UTF-16 length. Unlike Rust's
    // file APIs, the raw Win32 rename does not automatically handle long paths.
    let absolute = std::path::absolute(path)?;
    let mut wide: Vec<u16> = absolute.as_os_str().encode_wide().collect();
    if wide.contains(&0) {
        return Err(Error::new(ErrorKind::InvalidInput, "embedded NUL in path"));
    }

    // MAX_PATH includes the terminating NUL. Canonicalizing only an existing
    // parent uses Rust's documented Windows long-path representation while
    // preserving the final name (including a nonexistent destination).
    // Do not canonicalize a source file or destination itself: that could
    // follow a final-component symlink or require the target to exist.
    if wide.len() >= 260 {
        let parent = absolute
            .parent()
            .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "missing path parent"))?;
        let name = absolute
            .file_name()
            .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "missing file name"))?;
        wide = std::fs::canonicalize(parent)?
            .join(name)
            .as_os_str()
            .encode_wide()
            .collect();
    }

    wide.push(0);
    Ok(wide)
}

#[cfg(windows)]
fn publish_path(from: &Path, to: &Path, overwrite: bool) -> Result<(), std::io::Error> {
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };

    let from_wide = publish_wide_path(from)?;
    let to_wide = publish_wide_path(to)?;
    let ok = unsafe {
        MoveFileExW(
            from_wide.as_ptr(),
            to_wide.as_ptr(),
            MOVEFILE_WRITE_THROUGH
                | if overwrite {
                    MOVEFILE_REPLACE_EXISTING
                } else {
                    0
                },
        )
    };

    if ok == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn publish_path(from: &Path, to: &Path, overwrite: bool) -> Result<(), std::io::Error> {
    if overwrite {
        std::fs::rename(from, to)
    } else {
        // hard_link is atomic and refuses an existing destination. The staged
        // source is in the same directory, so no cross-volume copy is needed.
        std::fs::hard_link(from, to)?;
        let _ = std::fs::remove_file(from);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use editor_core::ProjectRevision;
    use tempfile::tempdir;

    use crate::{load, save_atomic, test_project};

    #[test]
    fn new_project_never_replaces_existing_file_or_creates_missing_parent() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("new.vcut");
        let project = test_project();
        let first = super::save_new_atomic(&path, &project, ProjectRevision::new(0)).unwrap();
        assert_eq!(first.path, path);
        let before = std::fs::read(&path).unwrap();
        let mut other = project.clone();
        other.name = "Not the original".into();
        assert!(super::save_new_atomic(&path, &other, ProjectRevision::new(1)).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(load(&path).unwrap().project, project);
        assert!(
            super::save_new_atomic(
                &dir.path().join("missing/new.vcut"),
                &other,
                ProjectRevision::new(0)
            )
            .is_err()
        );
        assert!(!dir.path().join("missing").exists());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn fault_before_replace_preserves_previous_canonical_vcut() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("project.vcut");
        let original = test_project();
        save_atomic(&path, &original, ProjectRevision::new(1)).unwrap();
        let canonical_before = std::fs::read(&path).unwrap();

        let mut changed = original.clone();
        changed.name = "Changed but not committed".into();

        let result = super::save_atomic_with_fault(
            &path,
            &changed,
            ProjectRevision::new(2),
            super::SaveFault::BeforeReplace,
        );
        assert!(result.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), canonical_before);

        let loaded = load(&path).unwrap();
        assert_eq!(loaded.project, original);
        assert_eq!(loaded.revision, ProjectRevision::new(1));
    }
}

#[cfg(all(test, windows))]
mod long_path_tests {
    use super::*;
    use crate::{find_recovery_candidates, load, test_project, write_recovery};
    use std::{fs, os::windows::ffi::OsStrExt};

    fn absolute_len(path: &Path) -> usize {
        std::path::absolute(path)
            .unwrap()
            .as_os_str()
            .encode_wide()
            .count()
    }

    fn long_parent(root: &Path, name: &str, minimum: usize) -> PathBuf {
        let mut parent = root.join("Проекты с пробелами");
        while absolute_len(&parent.join(name)) < minimum {
            parent = parent.join("nested-project-folder-0123456789");
        }
        fs::create_dir_all(&parent).unwrap();
        parent
    }

    #[test]
    fn maximum_component_name_save_and_retry() {
        let root = tempfile::tempdir().unwrap();
        // 245 Cyrillic code units + one supplementary character + 8 ASCII = 255.
        let name = format!("{}🎬abc.vcut", "я".repeat(245));
        assert_eq!(name.encode_utf16().count(), 255);
        let path = root.path().join(name);
        let original = test_project();
        let rev4 = ProjectRevision::new(4);
        let rev5 = ProjectRevision::new(5);
        let original_bytes = encode(&original, rev4).unwrap();
        // Independent control: Windows accepts the destination component itself.
        fs::write(&path, &original_bytes).unwrap();
        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        let mut changed = original.clone();
        changed.name = "Changed maximum component".into();
        assert!(save_new_atomic(&path, &changed, rev5).is_err());
        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        let fault_result = save_atomic_with_fault(&path, &changed, rev5, SaveFault::BeforeReplace);
        assert!(
            matches!(&fault_result, Err(ProjectIoError::InjectedBeforeReplace)),
            "staging must reach the injected fault: {fault_result:?}"
        );
        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        save_atomic(&path, &changed, rev5).unwrap();
        assert_eq!(load(&path).unwrap().project, changed);
        assert_eq!(load(&path).unwrap().revision, rev5);
        fs::remove_file(&path).unwrap();
        save_new_atomic(&path, &original, rev4).unwrap();
        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        root.close().unwrap();
    }

    #[test]
    fn long_path_locked_destination_preserves_bytes_and_allows_retry() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = tempfile::tempdir().unwrap();
        let parent = long_parent(root.path(), "locked.vcut", 270);
        let path = parent.join("locked.vcut");
        let project = test_project();
        let rev4 = ProjectRevision::new(4);
        let rev5 = ProjectRevision::new(5);
        save_new_atomic(&path, &project, rev4).unwrap();
        let before = fs::read(&path).unwrap();
        // Permit reading, but disallow deletion/replacement while held.
        let lock = OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&path)
            .unwrap();
        let mut changed = project.clone();
        changed.name = "Retry after unlock".into();
        let result = save_atomic(&path, &changed, rev5);
        assert!(result.is_err(), "locked destination was replaced");
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(load(&path).unwrap().revision, rev4);
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);
        drop(lock);
        save_atomic(&path, &changed, rev5).unwrap();
        assert_eq!(load(&path).unwrap().project, changed);
        assert_eq!(load(&path).unwrap().revision, rev5);
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);
        root.close().unwrap();
    }

    #[test]
    fn long_path_concurrent_new_save_has_one_winner() {
        let root = tempfile::tempdir().unwrap();
        let parent = long_parent(root.path(), "race.vcut", 270);
        let path = parent.join("race.vcut");
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let handles = [4, 5].map(|rev| {
                let barrier = &barrier;
                let path = &path;
                scope.spawn(move || {
                    let mut project = test_project();
                    project.name = format!("Writer {rev}");
                    barrier.wait();
                    (
                        rev,
                        save_new_atomic(path, &project, ProjectRevision::new(rev)),
                    )
                })
            });
            handles.map(|handle| handle.join().unwrap())
        });
        assert_eq!(
            results.iter().filter(|(_, result)| result.is_ok()).count(),
            1
        );
        let winner = results.iter().find(|(_, result)| result.is_ok()).unwrap().0;
        let loaded = load(&path).unwrap();
        assert_eq!(loaded.revision, ProjectRevision::new(winner));
        assert_eq!(loaded.project.name, format!("Writer {winner}"));
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);
        root.close().unwrap();
    }

    #[test]
    fn long_path_save_create_replace_fault_and_reopen() {
        let root = tempfile::tempdir().unwrap();
        let name = "Монтаж 🎬.vcut";
        let parent = long_parent(root.path(), name, 270);
        let path = parent.join(name);
        let original = test_project();
        let rev4 = ProjectRevision::new(4);
        let rev5 = ProjectRevision::new(5);
        let receipt = save_new_atomic(&path, &original, rev4).unwrap();
        assert_eq!(receipt.path, path);
        assert_eq!(receipt.revision, rev4);
        let original_bytes = fs::read(&path).unwrap();
        let mut changed = original.clone();
        changed.name = "Новая ревизия".into();

        assert!(save_new_atomic(&path, &changed, rev5).is_err());
        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        assert!(matches!(
            save_atomic_with_fault(&path, &changed, rev5, SaveFault::BeforeReplace),
            Err(ProjectIoError::InjectedBeforeReplace)
        ));
        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);
        assert_eq!(load(&path).unwrap().revision, rev4);

        save_atomic(&path, &changed, rev5).unwrap();
        let loaded = load(&path).unwrap();
        assert_eq!(loaded.project, changed);
        assert_eq!(loaded.revision, rev5);
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);
        root.close().unwrap();
    }

    #[test]
    fn long_path_recovery_discovery_preserves_canonical() {
        let root = tempfile::tempdir().unwrap();
        let name = "canonical.vcut";
        let parent = long_parent(root.path(), name, 270);
        let path = parent.join(name);
        let original = test_project();
        let rev4 = ProjectRevision::new(4);
        let rev7 = ProjectRevision::new(7);
        // Seed an existing project independently of the publish path, so
        // a recovery failure cannot be masked by a failed canonical save.
        let original_bytes = encode(&original, rev4).unwrap();
        fs::write(&path, &original_bytes).unwrap();
        let mut changed = original.clone();
        changed.name = "Recovery revision".into();
        let snapshot = write_recovery(&parent, &changed, rev7, 1_700_000_000_000).unwrap();
        let candidates = find_recovery_candidates(&parent, rev4).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].revision, rev7);
        assert_eq!(candidates[0].path, snapshot.path);
        let recovered = load(&snapshot.path).unwrap();
        assert_eq!(recovered.project, changed);
        assert_eq!(recovered.revision, rev7);
        assert_eq!(fs::read(&path).unwrap(), original_bytes);
        assert_eq!(
            fs::read_dir(snapshot.path.parent().unwrap())
                .unwrap()
                .count(),
            1
        );
        root.close().unwrap();
    }

    #[test]
    fn long_path_boundary_temp_can_exceed_limit_before_destination() {
        let root = tempfile::tempdir().unwrap();
        let name = "Монтаж.vcut";
        for length in [248, 259, 267] {
            let base = root.path().join(name);
            let remaining = length - absolute_len(&base) - 1;
            let parent = root.path().join("я".repeat(remaining));
            let path = parent.join(name);
            assert_eq!(absolute_len(&path), length);
            assert!(!parent.exists());
            let project = test_project();
            let revision = ProjectRevision::new(4);
            assert!(save_new_atomic(&path, &project, revision).is_err());
            assert!(!parent.exists());
            save_atomic(&path, &project, revision).unwrap();
            assert_eq!(load(&path).unwrap().project, project);
            assert_eq!(load(&path).unwrap().revision, revision);
            assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);
            let mut changed = project.clone();
            changed.name = "Second save".into();
            let revision = ProjectRevision::new(5);
            save_atomic(&path, &changed, revision).unwrap();
            assert_eq!(load(&path).unwrap().project, changed);
            assert_eq!(load(&path).unwrap().revision, revision);
            assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);
        }
        root.close().unwrap();
    }

    #[test]
    fn long_path_relative_metadata_and_relocation_no_replace() {
        let root = tempfile::Builder::new()
            .prefix("long-path-test-")
            .tempdir_in(".")
            .unwrap();
        let relative = PathBuf::from(root.path().file_name().unwrap());
        let parent = long_parent(&relative, "metadata.json", 270);
        let source = parent.join("metadata.json");
        let target = parent.join("metadata-moved.json");
        assert!(!source.is_absolute());
        write_new_atomic_bytes(&source, b"old").unwrap();
        assert!(write_new_atomic_bytes(&source, b"unexpected").is_err());
        assert_eq!(fs::read(&source).unwrap(), b"old");
        write_atomic_bytes(&source, b"new").unwrap();
        fs::write(&target, b"protected").unwrap();
        assert!(rename_no_replace(&source, &target).is_err());
        assert_eq!(fs::read(&source).unwrap(), b"new");
        assert_eq!(fs::read(&target).unwrap(), b"protected");
        fs::remove_file(&target).unwrap();
        rename_no_replace(&source, &target).unwrap();
        assert!(!source.exists());
        assert_eq!(fs::read(&target).unwrap(), b"new");

        let stage = parent.join("stage");
        let published = parent.join("published");
        fs::create_dir(&stage).unwrap();
        fs::write(stage.join("fixture"), b"owned").unwrap();
        fs::create_dir(&published).unwrap();
        assert!(rename_no_replace(&stage, &published).is_err());
        assert_eq!(fs::read(stage.join("fixture")).unwrap(), b"owned");
        assert_eq!(fs::read_dir(&published).unwrap().count(), 0);
        fs::remove_dir(&published).unwrap();
        rename_no_replace(&stage, &published).unwrap();
        assert!(!stage.exists());
        assert_eq!(fs::read(published.join("fixture")).unwrap(), b"owned");
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 2);
        root.close().unwrap();
    }
}
