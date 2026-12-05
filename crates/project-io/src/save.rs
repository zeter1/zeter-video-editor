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
fn publish_path(from: &Path, to: &Path, overwrite: bool) -> Result<(), std::io::Error> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };

    let from_wide: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to_wide: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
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
