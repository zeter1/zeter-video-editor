//! Explicit relocation of closed local project files. Publish a verified
//! destination before retiring the old pathname; never move original media.
use editor_core::Project;
use project_io::LoadedProject;
use serde::Serialize;
use std::{
    fs::{self, Metadata},
    io::{self, Read},
    path::{Component, Path, PathBuf},
};

const MAX_PROJECT_BYTES: u64 = 64 * 1024 * 1024;
const MAX_RECOVERY_BYTES: u64 = 128 * 1024 * 1024;
const MAX_TREE_ENTRIES: usize = 1000;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relocation {
    pub old_path: String,
    pub new_path: String,
    pub folder: bool,
    pub backup_path: Option<String>,
}

fn error(message: &str) -> String {
    message.into()
}

fn metadata(path: &Path) -> Result<Option<Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !super::project_library::is_reparse(&meta) => Ok(Some(meta)),
        Ok(_) => Err(error("Ссылки и точки повторной обработки не перемещаются.")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(error("Не удалось проверить файл или папку.")),
    }
}

fn absent(path: &Path) -> Result<(), String> {
    if metadata(path)?.is_some() {
        return Err(error("Файл или папка с таким именем уже существует."));
    }
    Ok(())
}

fn existing_dir(path: &Path) -> Result<bool, String> {
    match metadata(path)? {
        None => Ok(false),
        Some(meta) if meta.is_dir() => Ok(true),
        _ => Err(error("Ожидалась обычная папка.")),
    }
}

fn ordinary_file(path: &Path) -> Result<Metadata, String> {
    metadata(path)?
        .filter(|m| m.is_file() && m.len() <= MAX_PROJECT_BYTES)
        .ok_or_else(|| {
            error("Проект отсутствует, недоступен или слишком велик для безопасного переноса.")
        })
}

pub(crate) fn read_project(path: &Path) -> Result<(LoadedProject, Vec<u8>), String> {
    ordinary_file(path)?;
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(|_| error("Не удалось прочитать проект."))?
        .take(MAX_PROJECT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| error("Не удалось прочитать проект."))?;
    if bytes.len() as u64 > MAX_PROJECT_BYTES {
        return Err(error("Проект слишком велик."));
    }
    let project = project_io::decode(&bytes)
        .map_err(|_| error("Проект повреждён или имеет неподдерживаемый формат."))?;
    Ok((project, bytes))
}

fn rename_checked(from: &Path, to: &Path) -> Result<(), String> {
    absent(to)?;
    project_io::rename_no_replace(from, to)
        .map_err(|_| error("Не удалось переместить файл или папку без перезаписи."))
}

fn receipt(source: &Path, target: &Path, folder: bool, backup: Option<&Path>) -> Relocation {
    Relocation {
        old_path: source.to_string_lossy().into_owned(),
        new_path: target.to_string_lossy().into_owned(),
        folder,
        backup_path: backup.map(|p| p.to_string_lossy().into_owned()),
    }
}

pub fn rename_project(source: &Path, target: &Path) -> Result<Relocation, String> {
    if source.parent() != target.parent() {
        return Err(error("Переименование должно происходить в той же папке."));
    }
    read_project(source)?;
    rename_checked(source, target)?;
    Ok(receipt(source, target, false, None))
}

// Compute a relative fallback to the same resolved file, including parent
// components. Different drives retain only the validated absolute path.
fn relative_from(base: &Path, file: &Path) -> Result<Option<String>, String> {
    let base = fs::canonicalize(base).map_err(|_| error("Папка назначения недоступна."))?;
    let file = fs::canonicalize(file).map_err(|_| error("Исходный медиафайл недоступен."))?;
    let a: Vec<_> = base.components().collect();
    let b: Vec<_> = file.components().collect();
    let common = a
        .iter()
        .zip(&b)
        .take_while(|(left, right)| left == right)
        .count();
    // The volume prefix and root must agree. On non-Windows the root is one component.
    let min_common = if cfg!(windows) { 2 } else { 1 };
    if common < min_common {
        return Ok(None);
    }
    let mut path = PathBuf::new();
    for _ in common..a.len() {
        path.push("..");
    }
    for part in &b[common..] {
        path.push(part.as_os_str());
    }
    Ok(Some(path.to_string_lossy().into_owned()))
}

fn rebase<F>(project: &mut Project, old: &Path, new: &Path, resolve: &mut F) -> Result<(), String>
where
    F: FnMut(&mut Project, &Path) -> Result<(), String>,
{
    resolve(project, old)?;
    for item in &mut project.media {
        let path = PathBuf::from(&item.absolute_path);
        if !path.is_absolute() {
            return Err(error("Не удалось подтвердить абсолютный путь к медиа."));
        }
        // Normalize the resolved absolute spelling so it never depends on
        // a now-retired directory component (old/../media).
        let path = std::path::absolute(&path)
            .map_err(|_| error("Некорректный абсолютный путь к медиа."))?;
        item.absolute_path = path.to_string_lossy().into_owned();
        if item.project_relative_path.is_some() {
            item.project_relative_path = relative_from(new, &path)?;
        }
    }
    Ok(())
}

fn recovery_dir(parent: &Path, project: &Project) -> PathBuf {
    parent.join("recovery").join(project.id.get().to_string())
}

fn plan_recovery<F>(
    old: &Path,
    new: &Path,
    project: &Project,
    resolve: &mut F,
) -> Result<Vec<(String, LoadedProject)>, String>
where
    F: FnMut(&mut Project, &Path) -> Result<(), String>,
{
    if !existing_dir(&old.join("recovery"))? {
        return Ok(Vec::new());
    }
    let directory = recovery_dir(old, project);
    if !existing_dir(&directory)? {
        return Ok(Vec::new());
    }
    let mut snapshots = Vec::new();
    let mut total = 0u64;
    for entry in
        fs::read_dir(&directory).map_err(|_| error("Не удалось прочитать резервные снимки."))?
    {
        let entry = entry.map_err(|_| error("Не удалось прочитать резервный снимок."))?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| error("Недопустимое имя резервного снимка."))?;
        if snapshots.len() >= 20 || !name.starts_with("snapshot-") || !name.ends_with(".vcut") {
            return Err(error("Неизвестные данные восстановления: перенос отменён."));
        }
        total = total.saturating_add(ordinary_file(&entry.path())?.len());
        if total > MAX_RECOVERY_BYTES {
            return Err(error(
                "Слишком большой объём восстановления для безопасного переноса.",
            ));
        }
        let (mut loaded, _) = read_project(&entry.path())?;
        if loaded.project.id != project.id {
            return Err(error("Резервный снимок принадлежит другому проекту."));
        }
        rebase(&mut loaded.project, old, new, resolve)?;
        snapshots.push((name, loaded));
    }
    Ok(snapshots)
}

pub fn move_project<F>(source: &Path, target: &Path, mut resolve: F) -> Result<Relocation, String>
where
    F: FnMut(&mut Project, &Path) -> Result<(), String>,
{
    let old = source
        .parent()
        .ok_or_else(|| error("Некорректный исходный путь."))?;
    let new = target
        .parent()
        .ok_or_else(|| error("Некорректный путь назначения."))?;
    if old == new {
        return rename_project(source, target);
    }
    absent(target)?;
    let (mut loaded, original) = read_project(source)?;
    let name = source
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| error("Некорректное имя проекта."))?;
    // The original canonical bytes remain as an explicitly reported backup.
    // On interruption before this final rename both canonical files survive.
    let backup = old.join(format!(".{name}.moved-backup"));
    absent(&backup)?;
    let snapshots = plan_recovery(old, new, &loaded.project, &mut resolve)?;
    rebase(&mut loaded.project, old, new, &mut resolve)?;
    let recovery_root = new.join("recovery");
    let recovery_target = recovery_dir(new, &loaded.project);
    if existing_dir(&recovery_root)? {
        absent(&recovery_target)?;
    }
    // Stage recovery in an exclusive, hidden directory. Never overwrite an
    // existing recovery tree; preserve source recovery even after success.
    let staged = if snapshots.is_empty() {
        None
    } else {
        if !existing_dir(&recovery_root)? {
            fs::create_dir(&recovery_root)
                .map_err(|_| error("Не удалось создать папку восстановления назначения."))?;
        }
        // Keep an incomplete stage outside the recovery scanner's tree.
        let stage = new.join(format!(".{}-relocation-stage", loaded.project.id.get()));
        fs::create_dir(&stage).map_err(|_| {
            error("Не удалось подготовить резервные снимки; исходный проект сохранён.")
        })?;
        for (name, snapshot) in &snapshots {
            let path = stage.join(name);
            project_io::save_new_atomic(&path, &snapshot.project, snapshot.revision).map_err(
                |_| error("Не удалось подготовить восстановление; исходный проект сохранён."),
            )?;
            if read_project(&path)?.0 != *snapshot {
                return Err(error(
                    "Проверка резервного снимка не пройдена; исходный проект сохранён.",
                ));
            }
        }
        Some(stage)
    };
    project_io::save_new_atomic(target, &loaded.project, loaded.revision)
        .map_err(|_| error("Не удалось записать новый файл; исходный проект сохранён."))?;
    if read_project(target)?.0 != loaded {
        return Err(error(
            "Проверка копии не пройдена; исходный проект сохранён.",
        ));
    }
    if let Some(stage) = staged {
        rename_checked(&stage, &recovery_target)
            .map_err(|_| error("Перенос не завершён: копия проекта создана, исходный проект и восстановление сохранены."))?;
    }
    if read_project(source)?.1 != original {
        return Err(error(
            "Исходный файл изменился во время переноса. Оба файла сохранены.",
        ));
    }
    rename_checked(source, &backup)
        .map_err(|_| error("Не удалось убрать старый путь. Оба файла проекта сохранены."))?;
    if read_project(&backup)?.1 != original {
        // The source changed in the small window before the rename. Restore its
        // pathname when free; never replace any file that appeared meanwhile.
        let restored = rename_checked(&backup, source).is_ok();
        return Err(error(if restored {
            "Исходный файл изменился во время переноса; исходный путь восстановлен, копия сохранена."
        } else {
            "Исходный файл изменился; обе версии сохранены, проверьте резервную копию .moved-backup."
        }));
    }
    Ok(receipt(source, target, false, Some(&backup)))
}

fn lexical(path: &Path) -> Option<PathBuf> {
    let mut result = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if !result.pop() {
                    return None;
                }
            }
            _ => result.push(part.as_os_str()),
        }
    }
    Some(result)
}

fn check_folder_project(
    path: &Path,
    old_base: &Path,
    new_base: &Path,
    moving: &Path,
) -> Result<(), String> {
    let (loaded, _) = read_project(path)?;
    for media in loaded.project.media {
        let absolute = Path::new(&media.absolute_path);
        if !absolute.is_absolute() || lexical(absolute).is_none_or(|p| p.starts_with(moving)) {
            return Err(error(
                "Папка содержит путь к исходному медиа. Переименование отменено.",
            ));
        }
        if let Some(relative) = media.project_relative_path {
            let old = lexical(&old_base.join(&relative));
            let new = lexical(&new_base.join(&relative));
            if old.is_none() || old != new {
                return Err(error(
                    "Переименование изменит относительные пути к медиа. Сначала перенесите проекты по одному.",
                ));
            }
        }
    }
    Ok(())
}

fn inspect_tree(
    source: &Path,
    target: &Path,
    moving: &Path,
    recovery_base: Option<(&Path, &Path)>,
    depth: usize,
    count: &mut usize,
) -> Result<(), String> {
    if depth > 16 || !existing_dir(source)? {
        return Err(error("Не удалось безопасно проверить вложенные папки."));
    }
    for entry in
        fs::read_dir(source).map_err(|_| error("Не удалось проверить содержимое папки."))?
    {
        let entry = entry.map_err(|_| error("Не удалось проверить содержимое папки."))?;
        *count += 1;
        if *count > MAX_TREE_ENTRIES {
            return Err(error(
                "Слишком большая папка; переименуйте вложенные папки отдельно.",
            ));
        }
        let path = entry.path();
        let name = entry.file_name();
        let target_path = target.join(&name);
        let meta = metadata(&path)?.ok_or_else(|| error("Содержимое папки изменилось."))?;
        if meta.is_dir() {
            let base = if name.to_string_lossy().eq_ignore_ascii_case("recovery") {
                recovery_base.or(Some((source, target)))
            } else {
                recovery_base
            };
            inspect_tree(&path, &target_path, moving, base, depth + 1, count)?;
        } else if meta.is_file()
            && path
                .extension()
                .and_then(|x| x.to_str())
                .is_some_and(|x| x.eq_ignore_ascii_case("vcut"))
        {
            let (old_base, new_base) = recovery_base.unwrap_or((source, target));
            check_folder_project(&path, old_base, new_base, moving)?;
        } else if meta.is_file()
            && recovery_base.is_none()
            && super::project_library::reference_can_follow_folder(&path, moving)
        {
            // Moving this reference record does not change its external target.
        } else {
            return Err(error(
                "Папка содержит медиа или другие файлы. Они не будут перемещены автоматически.",
            ));
        }
    }
    Ok(())
}

pub fn rename_folder(
    source: &Path,
    target: &Path,
    active: Option<&Path>,
) -> Result<Relocation, String> {
    if source.parent() != target.parent() {
        return Err(error("Папку можно только переименовать на текущем уровне."));
    }
    absent(target)?;
    let canonical = fs::canonicalize(source).map_err(|_| error("Папка недоступна."))?;
    if active
        .and_then(|p| fs::canonicalize(p).ok())
        .is_some_and(|p| p.starts_with(&canonical))
    {
        return Err(error("Сначала закройте проект из этой папки."));
    }
    inspect_tree(source, target, source, None, 0, &mut 0)?;
    rename_checked(source, target)?;
    Ok(receipt(source, target, true, None))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::ProjectService;
    use editor_core::{MediaId, MediaRef, ProjectRevision};
    use tempfile::tempdir;

    fn project_at(path: &Path) -> project_io::LoadedProject {
        let mut service = ProjectService::empty();
        service.create_new_at("Interview", path).unwrap();
        project_io::load(path).unwrap()
    }

    fn media_ref(absolute: &Path, relative: &str, size: u64) -> MediaRef {
        MediaRef {
            id: MediaId::new(),
            absolute_path: absolute.to_string_lossy().into_owned(),
            project_relative_path: Some(relative.into()),
            file_size: size,
            duration: None,
            width: None,
            height: None,
        }
    }

    #[test]
    fn rename_preserves_bytes_and_recovery_and_never_replaces_destination() {
        let dir = tempdir().unwrap();
        let source = dir.path().join("first.vcut");
        let target = dir.path().join("renamed.vcut");
        let project = project_at(&source);
        let recovery =
            project_io::write_recovery(dir.path(), &project.project, ProjectRevision::new(1), 123)
                .unwrap();
        let before = fs::read(&source).unwrap();
        let recovery_before = fs::read(&recovery.path).unwrap();
        fs::write(&target, b"existing").unwrap();
        assert!(rename_project(&source, &target).is_err());
        assert_eq!(fs::read(&source).unwrap(), before);
        assert_eq!(fs::read(&target).unwrap(), b"existing");
        fs::remove_file(&target).unwrap();
        rename_project(&source, &target).unwrap();
        assert!(!source.exists());
        assert_eq!(fs::read(&target).unwrap(), before);
        assert_eq!(fs::read(&recovery.path).unwrap(), recovery_before);
    }

    #[test]
    fn move_rebases_relative_only_media_and_recovery_keeps_originals_and_revision() {
        let dir = tempdir().unwrap();
        let old = dir.path().join("old");
        let new = dir.path().join("new");
        fs::create_dir(&old).unwrap();
        fs::create_dir(&new).unwrap();
        let source = old.join("interview.vcut");
        let target = new.join("interview.vcut");
        let mut loaded = project_at(&source);
        let media = old.join("source.mp4");
        fs::write(&media, b"real fixture bytes").unwrap();
        loaded
            .project
            .media
            .push(media_ref(&old.join("missing.mp4"), "source.mp4", 18));
        project_io::save_atomic(&source, &loaded.project, ProjectRevision::new(3)).unwrap();
        let snapshot =
            project_io::write_recovery(&old, &loaded.project, ProjectRevision::new(4), 123)
                .unwrap();
        let original = fs::read(&source).unwrap();
        let original_recovery = fs::read(&snapshot.path).unwrap();
        let resolve = |project: &mut editor_core::Project, base: &Path| -> Result<(), String> {
            for item in &mut project.media {
                match project_io::resolve_media(item, base) {
                    project_io::MediaResolution::Resolved(path) => {
                        item.absolute_path = path.to_string_lossy().into_owned()
                    }
                    _ => return Err("unavailable".into()),
                }
            }
            Ok(())
        };
        let result = move_project(&source, &target, resolve).unwrap();
        assert!(!source.exists());
        let backup = PathBuf::from(result.backup_path.unwrap());
        assert_eq!(fs::read(backup).unwrap(), original);
        let moved = project_io::load(&target).unwrap();
        assert_eq!(moved.project.id, loaded.project.id);
        assert_eq!(moved.revision, ProjectRevision::new(3));
        assert_eq!(moved.project.sequences, loaded.project.sequences);
        assert_eq!(
            fs::canonicalize(
                new.join(
                    moved.project.media[0]
                        .project_relative_path
                        .as_ref()
                        .unwrap()
                )
            )
            .unwrap(),
            fs::canonicalize(&media).unwrap()
        );
        assert_eq!(fs::read(&media).unwrap(), b"real fixture bytes");
        assert_eq!(fs::read(&snapshot.path).unwrap(), original_recovery);
        let candidates = project_io::find_recovery_candidates(&new, moved.revision).unwrap();
        assert_eq!(candidates.len(), 1);
        let recovered = project_io::load(&candidates[0].path).unwrap();
        assert_eq!(recovered.revision, ProjectRevision::new(4));
        assert_eq!(
            fs::canonicalize(&recovered.project.media[0].absolute_path).unwrap(),
            fs::canonicalize(&media).unwrap()
        );
    }

    #[cfg(windows)]
    #[test]
    fn long_path_project_service_and_move_preserve_revisions_and_media() {
        use editor_core::RequestId;
        use std::os::windows::ffi::OsStrExt;

        let dir = tempdir().unwrap();
        let deep = |label: &str| {
            let mut path = dir.path().join(label);
            while path.join("Интервью.vcut").as_os_str().encode_wide().count() < 270 {
                path = path.join("nested-project-folder-0123456789");
            }
            fs::create_dir_all(&path).unwrap();
            path
        };
        let old = deep("Старое расположение");
        let new = deep("Новое расположение");
        let source = old.join("Интервью.vcut");
        let target = new.join("Интервью.vcut");
        let media = old.join("source.mp4");
        let media2 = old.join("source2.mp4");
        fs::write(&media, b"source fixture").unwrap();
        fs::write(&media2, b"second fixture").unwrap();

        let mut service = ProjectService::empty();
        let initial = service.create_new_at("Интервью", &source).unwrap();
        assert_eq!(service.current_path(), Some(source.as_path()));
        assert!(service.create_new_at("Collision", &source).is_err());
        assert_eq!(service.snapshot().unwrap().project, initial.project);
        assert_eq!(service.snapshot().unwrap().revision, initial.revision);

        service
            .import_media(
                RequestId::new(),
                initial.revision,
                media_ref(&media, "source.mp4", fs::metadata(&media).unwrap().len()),
            )
            .unwrap();
        let saved = service.save(&source).unwrap();
        let canonical_bytes = fs::read(&source).unwrap();
        assert_eq!(saved.revision, ProjectRevision::new(1));
        service
            .import_media(
                RequestId::new(),
                saved.revision,
                media_ref(&media2, "source2.mp4", fs::metadata(&media2).unwrap().len()),
            )
            .unwrap();
        let edited = service.snapshot().unwrap();
        let snapshot = service
            .write_recovery_snapshot(&old, 1_700_000_000_000)
            .unwrap();
        let recovery_bytes = fs::read(&snapshot.path).unwrap();

        let mut reopened = ProjectService::empty();
        let canonical = reopened.open(&source).unwrap();
        assert_eq!(canonical.project, saved.project);
        assert_eq!(canonical.revision, saved.revision);
        let candidates = reopened.recovery_candidates(&old).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].revision, edited.revision);
        let recovered = reopened
            .open_recovery(&source, &candidates[0].path)
            .unwrap();
        assert_eq!(recovered.project, edited.project);
        assert_eq!(recovered.revision, ProjectRevision::new(2));
        assert_eq!(fs::read(&source).unwrap(), canonical_bytes);

        fs::write(&target, b"protected").unwrap();
        assert!(move_project(&source, &target, |_, _| Ok(())).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"protected");
        assert_eq!(fs::read(&source).unwrap(), canonical_bytes);
        fs::remove_file(&target).unwrap();
        let moved = move_project(&source, &target, |project, base| {
            for item in &mut project.media {
                match project_io::resolve_media(item, base) {
                    project_io::MediaResolution::Resolved(path) => {
                        item.absolute_path = path.to_string_lossy().into_owned();
                    }
                    _ => return Err("unavailable".into()),
                }
            }
            Ok(())
        })
        .unwrap();
        assert!(!source.exists());
        assert_eq!(
            fs::read(moved.backup_path.unwrap()).unwrap(),
            canonical_bytes
        );
        assert_eq!(fs::read(&snapshot.path).unwrap(), recovery_bytes);
        let mut destination = ProjectService::empty();
        let moved_project = destination.open(&target).unwrap();
        assert_eq!(moved_project.project.id, saved.project.id);
        assert_eq!(moved_project.revision, saved.revision);
        let candidates = destination.recovery_candidates(&new).unwrap();
        assert_eq!(candidates.len(), 1);
        let recovered = destination
            .open_recovery(&target, &candidates[0].path)
            .unwrap();
        assert_eq!(recovered.revision, edited.revision);
        assert_eq!(recovered.project.media.len(), 2);
        for (item, expected) in recovered.project.media.iter().zip([&media, &media2]) {
            assert_eq!(
                fs::canonicalize(&item.absolute_path).unwrap(),
                fs::canonicalize(expected).unwrap()
            );
            assert_eq!(
                fs::canonicalize(new.join(item.project_relative_path.as_ref().unwrap())).unwrap(),
                fs::canonicalize(expected).unwrap()
            );
        }
        destination.save(&target).unwrap();
        assert_eq!(project_io::load(&target).unwrap().revision, edited.revision);
        assert_eq!(fs::read(&media).unwrap(), b"source fixture");
        assert_eq!(fs::read(&media2).unwrap(), b"second fixture");
        dir.close().unwrap();
    }

    #[test]
    fn move_rejects_missing_media_and_destination_recovery_conflict_without_modifying_source() {
        let dir = tempdir().unwrap();
        let source = dir.path().join("source.vcut");
        let new = dir.path().join("new");
        fs::create_dir(&new).unwrap();
        let target = new.join("target.vcut");
        let loaded = project_at(&source);
        let original = fs::read(&source).unwrap();
        assert!(move_project(&source, &target, |_, _| Err("missing".into())).is_err());
        assert!(!target.exists());
        assert_eq!(fs::read(&source).unwrap(), original);
        project_io::write_recovery(dir.path(), &loaded.project, ProjectRevision::new(1), 123)
            .unwrap();
        let recovery_dest = new
            .join("recovery")
            .join(loaded.project.id.get().to_string());
        fs::create_dir_all(&recovery_dest).unwrap();
        fs::write(recovery_dest.join("existing"), b"keep").unwrap();
        assert!(move_project(&source, &target, |_, _| Ok(())).is_err());
        assert!(!target.exists());
        assert_eq!(fs::read(&source).unwrap(), original);
        assert_eq!(fs::read(recovery_dest.join("existing")).unwrap(), b"keep");
    }

    #[test]
    fn folder_rename_keeps_nested_project_bytes_but_rejects_any_non_project_file() {
        let dir = tempdir().unwrap();
        let source = dir.path().join("folder");
        let target = dir.path().join("renamed");
        fs::create_dir(&source).unwrap();
        fs::create_dir(source.join("nested")).unwrap();
        let file = source.join("nested").join("a.vcut");
        project_at(&file);
        let before = fs::read(&file).unwrap();
        let media = source.join("media.mp4");
        fs::write(&media, b"keep").unwrap();
        assert!(rename_folder(&source, &target, None).is_err());
        assert_eq!(fs::read(&media).unwrap(), b"keep");
        fs::remove_file(&media).unwrap();
        rename_folder(&source, &target, None).unwrap();
        assert!(!source.exists());
        assert_eq!(
            fs::read(target.join("nested").join("a.vcut")).unwrap(),
            before
        );
    }
}
