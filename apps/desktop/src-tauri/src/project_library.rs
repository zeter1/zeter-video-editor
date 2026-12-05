//! Bounded, explicitly chosen local project folders. Never traverse media or
//! recovery data, and never follow a Windows junction or symbolic link.
use crate::{app::AppState, contracts::ProjectSnapshotDto, error::AppError};
use serde::Serialize;
use std::{
    fs::{self, Metadata},
    io,
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};
use tauri::{Manager, State};

const MAX_ENTRIES: usize = 1000;
const MAX_DEPTH: usize = 16;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryEntry {
    name: String,
    path: String,
    kind: &'static str,
    size_bytes: Option<u64>,
    modified_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct LibraryListing {
    entries: Vec<LibraryEntry>,
    truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFileInfo {
    path: String,
    status: &'static str,
    size_bytes: Option<u64>,
    modified_ms: Option<u64>,
}

fn is_reparse(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // FILE_ATTRIBUTE_REPARSE_POINT, including directory junctions.
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    false
}

fn valid_name(name: &str) -> bool {
    if name.is_empty()
        || name.chars().count() > 100
        || name.starts_with('.')
        || name.ends_with(['.', ' '])
        || name.trim() != name
        || name
            .chars()
            .any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ((stem.starts_with("COM") || stem.starts_with("LPT"))
        && matches!(
            &stem[3..],
            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
        ))
    {
        return false;
    }
    !name.eq_ignore_ascii_case("recovery") && !name.eq_ignore_ascii_case("cache")
}

fn safe_absolute(path: &Path) -> bool {
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return false;
    }
    #[cfg(windows)]
    {
        // Only ordinary local drive syntax; no device/UNC path supplied by renderer.
        use std::path::Prefix;
        matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
    }
    #[cfg(not(windows))]
    true
}

fn checked_folder(root: &str, folders: &[String]) -> Result<PathBuf, String> {
    let path = PathBuf::from(root);
    if root.len() > 4096
        || !safe_absolute(&path)
        || folders.len() > MAX_DEPTH
        || folders.iter().any(|name| !valid_name(name))
    {
        return Err("Недопустимый путь папки проектов.".into());
    }
    // Reject links along the complete path, not just its last component.
    let ancestors: Vec<_> = path.ancestors().collect();
    for ancestor in ancestors.into_iter().rev() {
        let metadata = fs::symlink_metadata(ancestor)
            .map_err(|_| "Корневая папка проектов недоступна.".to_string())?;
        if !metadata.is_dir() || is_reparse(&metadata) {
            return Err(
                "Папка проектов не может быть ссылкой или точкой повторной обработки.".into(),
            );
        }
    }
    let mut folder = path;
    for name in folders {
        folder.push(name);
        let metadata = fs::symlink_metadata(&folder)
            .map_err(|_| "Выбранная папка проектов недоступна.".to_string())?;
        if !metadata.is_dir() || is_reparse(&metadata) {
            return Err("Выбранная папка не является обычным каталогом.".into());
        }
    }
    Ok(folder)
}

fn vcut(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("vcut"))
}

fn modified_ms(metadata: &Metadata) -> Option<u64> {
    metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

fn list_folder(root: &str, folders: &[String]) -> Result<LibraryListing, String> {
    let folder = checked_folder(root, folders)?;
    let dir =
        fs::read_dir(folder).map_err(|_| "Не удалось прочитать папку проектов.".to_string())?;
    let mut entries = Vec::new();
    let mut truncated = false;
    for (index, entry) in dir.enumerate() {
        if index == MAX_ENTRIES {
            truncated = true;
            break;
        }
        let entry = entry.map_err(|_| "Не удалось прочитать содержимое папки.".to_string())?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_reparse(&metadata) {
            continue;
        }
        let is_folder = metadata.is_dir() && valid_name(&name);
        let is_project = metadata.is_file() && vcut(&path);
        if is_folder || is_project {
            entries.push(LibraryEntry {
                name,
                path: path.to_string_lossy().into_owned(),
                kind: if is_folder { "folder" } else { "project" },
                size_bytes: is_project.then(|| metadata.len()),
                modified_ms: modified_ms(&metadata),
            });
        }
    }
    entries.sort_by(|a, b| {
        b.kind
            .cmp(a.kind)
            .reverse()
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(LibraryListing { entries, truncated })
}

fn create_folder(root: &str, folders: &[String], name: &str) -> Result<(), String> {
    if !valid_name(name) || folders.len() >= MAX_DEPTH {
        return Err("Недопустимое имя или глубина папки.".into());
    }
    let folder = checked_folder(root, folders)?;
    // Single directory, no recursive creation or overwrite.
    fs::create_dir(folder.join(name)).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists {
            "Папка или файл с таким именем уже существует.".into()
        } else {
            "Не удалось создать папку.".into()
        }
    })
}

fn inspect_file(path: &str) -> ProjectFileInfo {
    let mut info = ProjectFileInfo {
        path: path.into(),
        status: "unavailable",
        size_bytes: None,
        modified_ms: None,
    };
    let p = Path::new(path);
    if path.len() > 4096 || !safe_absolute(p) || !vcut(p) {
        return info;
    }
    if let Some(parent) = p.parent() {
        let ancestors: Vec<_> = parent.ancestors().collect();
        for ancestor in ancestors.into_iter().rev() {
            match fs::symlink_metadata(ancestor) {
                Ok(metadata) if metadata.is_dir() && !is_reparse(&metadata) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    info.status = "missing";
                    return info;
                }
                _ => return info,
            }
        }
    }
    match fs::symlink_metadata(p) {
        Ok(metadata) if metadata.is_file() && !is_reparse(&metadata) => {
            info.status = "available";
            info.size_bytes = Some(metadata.len());
            info.modified_ms = modified_ms(&metadata);
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => info.status = "missing",
        _ => {}
    }
    info
}

#[derive(Debug, Serialize)]
pub struct CreatedProject {
    path: String,
    snapshot: ProjectSnapshotDto,
}

fn new_project_path(root: &str, folders: &[String], name: &str) -> Result<PathBuf, String> {
    if !valid_name(name) {
        return Err("Недопустимое имя файла проекта.".into());
    }
    Ok(checked_folder(root, folders)?.join(format!("{name}.vcut")))
}

#[tauri::command]
pub fn project_library_create_project(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    root: String,
    folders: Vec<String>,
    name: String,
) -> Result<CreatedProject, String> {
    main_only(&window)?;
    let path = new_project_path(&root, &folders, &name)?;
    let mut project = state
        .project
        .lock()
        .map_err(|_| "Сервис проекта недоступен.".to_string())?;
    state
        .preview
        .cancel()
        .map_err(|_| "Не удалось остановить предпросмотр.".to_string())?;
    state
        .short_preview
        .cancel()
        .map_err(|_| "Не удалось остановить предпросмотр Short.".to_string())?;
    let snapshot = project.create_new_at(&name, &path).map_err(|error| {
        if matches!(&error, AppError::ProjectIo(project_io::ProjectIoError::Io(e)) if e.kind() == io::ErrorKind::AlreadyExists) {
            "Файл проекта с таким именем уже существует.".to_string()
        } else {
            "Не удалось создать файл проекта. Текущий проект не изменён.".to_string()
        }
    })?;
    Ok(CreatedProject {
        path: path.to_string_lossy().into_owned(),
        snapshot,
    })
}

fn main_only(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Библиотека доступна только в главном окне.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn project_library_list(
    window: tauri::WebviewWindow,
    root: String,
    folders: Vec<String>,
) -> Result<LibraryListing, String> {
    main_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || list_folder(&root, &folders))
        .await
        .map_err(|_| "Не удалось прочитать библиотеку проектов.".to_string())?
}

#[tauri::command]
pub async fn project_library_create_folder(
    window: tauri::WebviewWindow,
    root: String,
    folders: Vec<String>,
    name: String,
) -> Result<(), String> {
    main_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || create_folder(&root, &folders, &name))
        .await
        .map_err(|_| "Не удалось создать папку.".to_string())?
}

#[tauri::command]
pub async fn project_library_inspect(
    window: tauri::WebviewWindow,
    paths: Vec<String>,
) -> Result<Vec<ProjectFileInfo>, String> {
    main_only(&window)?;
    if paths.len() > 40 || paths.iter().any(|p| p.len() > 4096) {
        return Err("Слишком много путей проектов.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        paths.iter().map(|path| inspect_file(path)).collect()
    })
    .await
    .map_err(|_| "Не удалось получить сведения о проектах.".to_string())
}

// Store metadata outside project directories; never depend on WebView's
// delayed localStorage flush. Explicit test profiles stay isolated.
fn state_path(window: &tauri::WebviewWindow, key: &str) -> Result<PathBuf, String> {
    main_only(window)?;
    let filename = match key {
        "recent" => "recent-v1.json",
        "location" => "location-v1.json",
        _ => return Err("Неизвестный параметр библиотеки.".into()),
    };
    let app = window.app_handle();
    let dir = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .and_then(|w| w.data_directory.clone())
        .map(Ok)
        .unwrap_or_else(|| app.path().app_local_data_dir())
        .map_err(|_| "Папка настроек приложения недоступна.".to_string())?;
    Ok(dir.join("project-library").join(filename))
}

const MAX_STATE_BYTES: usize = 200_000;

fn read_state(path: &Path) -> Result<Option<String>, String> {
    use std::io::Read;
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Не удалось прочитать настройки библиотеки.".into()),
    };
    let mut bytes = Vec::new();
    file.take((MAX_STATE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| "Не удалось прочитать настройки библиотеки.".to_string())?;
    if bytes.len() > MAX_STATE_BYTES {
        return Err("Настройки библиотеки слишком велики.".into());
    }
    let json =
        String::from_utf8(bytes).map_err(|_| "Некорректные настройки библиотеки.".to_string())?;
    serde_json::from_str::<serde_json::Value>(&json)
        .map_err(|_| "Некорректные настройки библиотеки.".to_string())?;
    Ok(Some(json))
}

fn write_state(path: &Path, json: &str) -> Result<(), String> {
    if json.len() > MAX_STATE_BYTES || serde_json::from_str::<serde_json::Value>(json).is_err() {
        return Err("Некорректные настройки библиотеки.".into());
    }
    project_io::write_atomic_bytes(path, json.as_bytes())
        .map_err(|_| "Не удалось сохранить настройки библиотеки.".into())
}

#[tauri::command]
pub fn project_library_read_state(
    window: tauri::WebviewWindow,
    key: String,
) -> Result<Option<String>, String> {
    read_state(&state_path(&window, &key)?)
}

#[tauri::command]
pub fn project_library_write_state(
    window: tauri::WebviewWindow,
    key: String,
    json: String,
) -> Result<(), String> {
    write_state(&state_path(&window, &key)?, &json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn library_state_is_immediately_persisted_and_invalid_write_preserves_previous() {
        let root = tempdir().unwrap();
        let path = root.path().join("settings").join("recent-v1.json");
        assert_eq!(read_state(&path).unwrap(), None);
        write_state(&path, "[1]").unwrap();
        assert_eq!(read_state(&path).unwrap().as_deref(), Some("[1]"));
        write_state(&path, "[2]").unwrap();
        assert!(write_state(&path, "invalid").is_err());
        assert_eq!(read_state(&path).unwrap().as_deref(), Some("[2]"));
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn folders_are_real_bounded_and_do_not_include_recovery_or_media() {
        let root = tempdir().unwrap();
        let base = root.path().to_str().unwrap();
        create_folder(base, &[], "Интервью").unwrap();
        create_folder(base, &["Интервью".into()], "Shorts").unwrap();
        fs::write(root.path().join("first.vcut"), b"fixture").unwrap();
        fs::write(root.path().join("original.mp4"), b"media").unwrap();
        fs::create_dir(root.path().join("recovery")).unwrap();
        let result = list_folder(base, &[]).unwrap();
        assert_eq!(result.entries.len(), 2);
        assert!(
            result
                .entries
                .iter()
                .any(|e| e.name == "Интервью" && e.kind == "folder")
        );
        let file = result
            .entries
            .iter()
            .find(|e| e.name == "first.vcut")
            .unwrap();
        assert_eq!(file.size_bytes, Some(7));
        assert!(file.modified_ms.is_some());
        assert_eq!(
            list_folder(base, &["Интервью".into()]).unwrap().entries[0].name,
            "Shorts"
        );
        assert_eq!(
            fs::read(root.path().join("original.mp4")).unwrap(),
            b"media"
        );
    }

    #[test]
    fn invalid_names_traversal_and_conflicts_are_rejected_without_writes() {
        let root = tempdir().unwrap();
        let base = root.path().to_str().unwrap();
        for name in [
            "..", "a/b", "a\\b", "CON", "LPT1.txt", "name.", "recovery", "x:stream",
        ] {
            assert!(create_folder(base, &[], name).is_err(), "{name}");
        }
        assert!(list_folder(base, &["..".into()]).is_err());
        create_folder(base, &[], "existing").unwrap();
        assert!(create_folder(base, &[], "existing").is_err());
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn creation_collision_leaves_current_editor_and_disk_unchanged() {
        let root = tempdir().unwrap();
        let base = root.path().to_str().unwrap();
        create_folder(base, &[], "Folder").unwrap();
        let path = new_project_path(base, &["Folder".into()], "Test").unwrap();
        let mut service = crate::app::project_service::ProjectService::empty();
        let created = service.create_new_at("Test", &path).unwrap();
        let before = fs::read(&path).unwrap();
        let other = service.create_new("Unsaved").unwrap();
        assert!(service.create_new_at("Test", &path).is_err());
        assert_eq!(service.snapshot().unwrap(), other);
        assert_eq!(fs::read(&path).unwrap(), before);
        let opened = service.open(&path).unwrap();
        assert_eq!(opened, created);
    }

    #[test]
    fn recent_file_metadata_distinguishes_missing_from_existing_without_opening_project() {
        let root = tempdir().unwrap();
        let path = root.path().join("test.vcut");
        fs::write(&path, b"not parsed").unwrap();
        let info = inspect_file(path.to_str().unwrap());
        assert_eq!(info.status, "available");
        assert_eq!(info.size_bytes, Some(10));
        fs::remove_file(&path).unwrap();
        assert_eq!(inspect_file(path.to_str().unwrap()).status, "missing");
        assert_eq!(inspect_file("relative.vcut").status, "unavailable");
    }
}
