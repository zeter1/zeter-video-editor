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
    #[serde(skip_serializing_if = "Option::is_none")]
    target_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<&'static str>,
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

pub(crate) fn is_reparse(metadata: &Metadata) -> bool {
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

pub(crate) fn safe_absolute(path: &Path) -> bool {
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
                target_path: None,
                status: None,
                size_bytes: is_project.then(|| metadata.len()),
                modified_ms: modified_ms(&metadata),
            });
        } else if metadata.is_file() {
            if let Some(entry) = reference_entry(&path, &name) {
                entries.push(entry);
            }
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

const REFERENCE_SUFFIX: &str = ".zeter-link";
const MAX_REFERENCE_BYTES: u64 = 32_768;

#[derive(Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectReference {
    version: u8,
    target_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    link_name: Option<String>,
}

fn reference_name(name: &str) -> bool {
    entry_path(Path::new(""), name, false).is_ok()
}

fn read_reference(path: &Path) -> Option<ProjectReference> {
    use std::io::Read;
    let name = path.file_name()?.to_str()?.strip_suffix(REFERENCE_SUFFIX)?;
    if !reference_name(name) {
        return None;
    }
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || is_reparse(&metadata) || metadata.len() > MAX_REFERENCE_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_REFERENCE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_REFERENCE_BYTES {
        return None;
    }
    let record: ProjectReference = serde_json::from_slice(&bytes).ok()?;
    let target = Path::new(&record.target_path);
    let target_name = target.file_name()?.to_str()?;
    let name_matches = match record.version {
        1 => record.link_name.is_none() && target_name == name,
        2 => record.link_name.as_deref() == Some(name),
        _ => false,
    };
    if !name_matches
        || record.target_path.len() > 4096
        || !safe_absolute(target)
        || !vcut(target)
        || !reference_name(target_name)
    {
        return None;
    }
    Some(record)
}

fn reference_entry(path: &Path, name: &str) -> Option<LibraryEntry> {
    let record = read_reference(path)?;
    let info = inspect_file(&record.target_path);
    Some(LibraryEntry {
        name: name.strip_suffix(REFERENCE_SUFFIX)?.into(),
        path: path.to_string_lossy().into_owned(),
        kind: "reference",
        target_path: Some(record.target_path),
        status: Some(info.status),
        size_bytes: info.size_bytes,
        modified_ms: info.modified_ms,
    })
}

// Serialize mutations of sidecars within this process. External filesystem
// mutation is not a supported concurrent editing protocol.
static REFERENCE_MUTATION_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn validate_reference_target(root: &str, target_path: &str) -> Result<String, String> {
    if inspect_file(target_path).status != "available" {
        return Err("Исходный проект недоступен.".into());
    }
    let target = Path::new(target_path);
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| reference_name(n))
        .ok_or_else(|| "Недопустимое имя проекта.".to_string())?;
    let canonical_root = fs::canonicalize(root).map_err(|_| "Папка недоступна.".to_string())?;
    let canonical_target =
        fs::canonicalize(target).map_err(|_| "Проект недоступен.".to_string())?;
    if canonical_target.starts_with(&canonical_root) {
        return Err("Проект уже находится в библиотеке.".into());
    }
    crate::project_relocation::read_project(target)?;
    Ok(name.to_owned())
}

fn add_reference(root: &str, folders: &[String], target_path: &str) -> Result<(), String> {
    let _guard = REFERENCE_MUTATION_LOCK
        .lock()
        .map_err(|_| "Библиотека занята.".to_string())?;
    let folder = checked_folder(root, folders)?;
    let name = validate_reference_target(root, target_path)?;
    if fs::symlink_metadata(folder.join(&name)).is_ok() {
        return Err("В папке уже есть проект с таким именем.".into());
    }
    let record = ProjectReference {
        version: 1,
        target_path: target_path.into(),
        link_name: None,
    };
    let bytes =
        serde_json::to_vec(&record).map_err(|_| "Не удалось подготовить ссылку.".to_string())?;
    project_io::write_new_atomic_bytes(&folder.join(format!("{name}{REFERENCE_SUFFIX}")), &bytes)
        .map_err(|_| "Не удалось добавить ссылку: возможно, имя уже занято.".to_string())
}

fn remove_reference(root: &str, folders: &[String], name: &str) -> Result<(), String> {
    let _guard = REFERENCE_MUTATION_LOCK
        .lock()
        .map_err(|_| "Библиотека занята.".to_string())?;
    let folder = checked_folder(root, folders)?;
    if !reference_name(name) {
        return Err("Недопустимое имя ссылки.".into());
    }
    let path = folder.join(format!("{name}{REFERENCE_SUFFIX}"));
    if read_reference(&path).is_none() {
        return Err("Ссылка недоступна или имеет неверный формат.".into());
    }
    // Never remove the referenced project.
    fs::remove_file(path).map_err(|_| "Не удалось убрать ссылку.".into())
}

// Preserve the sidecar's identity/name, even if the selected project was
// renamed. Version 1 remains readable; version 2 explicitly binds the alias
// to the sidecar filename. No project or media is written by this operation.
fn retarget_reference(
    root: &str,
    folders: &[String],
    name: &str,
    expected_target: &str,
    target_path: &str,
) -> Result<(), String> {
    let _guard = REFERENCE_MUTATION_LOCK
        .lock()
        .map_err(|_| "Библиотека занята.".to_string())?;
    let folder = checked_folder(root, folders)?;
    if !reference_name(name) {
        return Err("Недопустимое имя ссылки.".into());
    }
    let path = folder.join(format!("{name}{REFERENCE_SUFFIX}"));
    let old = read_reference(&path)
        .ok_or_else(|| "Ссылка недоступна или имеет неверный формат.".to_string())?;
    if old.target_path != expected_target || inspect_file(&old.target_path).status != "missing" {
        return Err("Состояние ссылки изменилось. Обновите папку.".into());
    }
    validate_reference_target(root, target_path)?;
    // Recheck the sidecar after validating a potentially slow target.
    let current = read_reference(&path).ok_or_else(|| "Ссылка изменилась.".to_string())?;
    if current.target_path != expected_target
        || inspect_file(&current.target_path).status != "missing"
    {
        return Err("Состояние ссылки изменилось. Обновите папку.".into());
    }
    let record = ProjectReference {
        version: 2,
        target_path: target_path.into(),
        link_name: Some(name.into()),
    };
    let bytes =
        serde_json::to_vec(&record).map_err(|_| "Не удалось подготовить ссылку.".to_string())?;
    project_io::write_atomic_bytes(&path, &bytes)
        .map_err(|_| "Не удалось сохранить новый путь ссылки.".to_string())
}

#[tauri::command]
pub async fn project_library_retarget_reference(
    window: tauri::WebviewWindow,
    root: String,
    folders: Vec<String>,
    name: String,
    expected_target: String,
    target_path: String,
) -> Result<(), String> {
    main_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        retarget_reference(&root, &folders, &name, &expected_target, &target_path)
    })
    .await
    .map_err(|_| "Не удалось восстановить ссылку.".to_string())?
}

pub(crate) fn reference_can_follow_folder(path: &Path, moving: &Path) -> bool {
    let Some(record) = read_reference(path) else {
        return false;
    };
    let target = Path::new(&record.target_path);
    // Only permit rename if the referenced path is outside the moved subtree.
    let prefix = |p: &Path| {
        p.components()
            .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
            .collect::<Vec<_>>()
    };
    !prefix(target).starts_with(&prefix(moving))
}

#[tauri::command]
pub async fn project_library_add_reference(
    window: tauri::WebviewWindow,
    root: String,
    folders: Vec<String>,
    target_path: String,
) -> Result<(), String> {
    main_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || add_reference(&root, &folders, &target_path))
        .await
        .map_err(|_| "Не удалось добавить ссылку.".to_string())?
}

#[tauri::command]
pub async fn project_library_remove_reference(
    window: tauri::WebviewWindow,
    root: String,
    folders: Vec<String>,
    name: String,
) -> Result<(), String> {
    main_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || remove_reference(&root, &folders, &name))
        .await
        .map_err(|_| "Не удалось убрать ссылку.".to_string())?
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

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelocateRequest {
    root: String,
    source_folders: Vec<String>,
    source_name: String,
    destination_folders: Vec<String>,
    new_name: String,
    folder: bool,
}

fn entry_path(parent: &Path, name: &str, folder: bool) -> Result<PathBuf, String> {
    let candidate = Path::new(name);
    let valid = if folder {
        valid_name(name)
    } else {
        candidate.file_name().and_then(|n| n.to_str()) == Some(name)
            && vcut(candidate)
            && candidate
                .file_stem()
                .and_then(|s| s.to_str())
                .is_some_and(valid_name)
    };
    if !valid {
        return Err("Недопустимое имя исходного файла или папки.".into());
    }
    Ok(parent.join(name))
}

#[tauri::command]
pub async fn project_library_relocate(
    window: tauri::WebviewWindow,
    request: RelocateRequest,
) -> Result<crate::project_relocation::Relocation, String> {
    use crate::{
        app::project_service::validate_project_media, project_relocation,
        runtime_manifest::ValidatedRuntime,
    };
    use media_engine::{ManagedRuntime, probe_media};
    main_only(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let source_folder = checked_folder(&request.root, &request.source_folders)?;
        let destination = checked_folder(&request.root, &request.destination_folders)?;
        let source = entry_path(&source_folder, &request.source_name, request.folder)?;
        if !valid_name(&request.new_name) { return Err("Недопустимое новое имя.".into()); }
        let target = destination.join(if request.folder { request.new_name } else {
            format!("{}.vcut", request.new_name)
        });
        let app_state = app.state::<AppState>();
        let project = app_state.project.lock().map_err(|_| "Сервис проекта недоступен.".to_string())?;
        if request.folder {
            return project_relocation::rename_folder(&source, &target, project.current_path());
        }
        let (source_project, _) = project_relocation::read_project(&source)?;
        if project.snapshot().is_ok_and(|s| s.project.id == source_project.project.id)
            || project.current_path().and_then(|p| fs::canonicalize(p).ok())
                .is_some_and(|p| fs::canonicalize(&source).ok().as_ref() == Some(&p)) {
            return Err("Сначала закройте или переключите открытый проект.".into());
        }
        let runtime = app.state::<ValidatedRuntime>();
        let media_runtime = ManagedRuntime::new(
            runtime.ffmpeg_path.clone(), runtime.ffprobe_path.clone(),
            runtime.manifest.ffmpeg.build_identity.clone(),
        );
        project_relocation::move_project(&source, &target, |project, parent| {
            validate_project_media(project, parent, &mut |candidate| {
                probe_media(&media_runtime, candidate).map_err(AppError::from)
            }).map_err(|_| "Не удалось подтвердить все исходные медиа и снимки восстановления. Перенос отменён.".to_string())
        })
    }).await.map_err(|_| "Операция перемещения прервана.".to_string())?
}

#[tauri::command]
pub fn project_library_close(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    expected_project_id: editor_core::ProjectId,
    expected_revision: editor_core::ProjectRevision,
) -> Result<(), String> {
    main_only(&window)?;
    let mut service = state
        .project
        .lock()
        .map_err(|_| "Сервис проекта недоступен.".to_string())?;
    let snapshot = service
        .snapshot()
        .map_err(|_| "Проект уже закрыт.".to_string())?;
    if snapshot.project.id != expected_project_id || snapshot.revision != expected_revision {
        return Err("Проект изменился. Проверьте его перед закрытием.".into());
    }
    state
        .preview
        .cancel()
        .map_err(|_| "Не удалось остановить предпросмотр.".to_string())?;
    state
        .short_preview
        .cancel()
        .map_err(|_| "Не удалось остановить предпросмотр Short.".to_string())?;
    *service = crate::app::ProjectService::empty();
    Ok(())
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
    fn external_reference_is_persistent_and_removal_preserves_project() {
        let root = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let base = root.path().to_str().unwrap();
        let target = outside.path().join("Interview.vcut");
        let target_path = target.to_str().unwrap();
        let mut service = crate::app::project_service::ProjectService::empty();
        service.create_new_at("Interview", &target).unwrap();
        let before = fs::read(&target).unwrap();
        create_folder(base, &[], "Folder").unwrap();
        let folders = ["Folder".into()];
        add_reference(base, &folders, target_path).unwrap();
        let sidecar = root.path().join("Folder/Interview.vcut.zeter-link");
        let record = fs::read(&sidecar).unwrap();
        assert!(add_reference(base, &folders, target_path).is_err());
        assert_eq!(fs::read(&sidecar).unwrap(), record);
        let listing = list_folder(base, &folders).unwrap();
        assert_eq!(listing.entries.len(), 1);
        assert_eq!(listing.entries[0].kind, "reference");
        assert_eq!(listing.entries[0].target_path.as_deref(), Some(target_path));
        assert_eq!(listing.entries[0].status, Some("available"));
        assert!(reference_can_follow_folder(
            &sidecar,
            &root.path().join("Folder")
        ));
        assert!(!reference_can_follow_folder(&sidecar, outside.path()));
        let moved = outside.path().join("held.vcut");
        fs::rename(&target, &moved).unwrap();
        assert_eq!(
            list_folder(base, &folders).unwrap().entries[0].status,
            Some("missing")
        );
        fs::rename(&moved, &target).unwrap();
        assert!(remove_reference(base, &folders, "../Interview.vcut").is_err());
        remove_reference(base, &folders, "Interview.vcut").unwrap();
        assert!(list_folder(base, &folders).unwrap().entries.is_empty());
        assert_eq!(fs::read(&target).unwrap(), before);
        assert_eq!(service.open(&target).unwrap().project.name, "Interview");
        let invalid = root.path().join("Folder/Bad.vcut.zeter-link");
        fs::write(&invalid, b"not a reference").unwrap();
        assert!(remove_reference(base, &folders, "Bad.vcut").is_err());
        assert_eq!(fs::read(&invalid).unwrap(), b"not a reference");
    }

    #[test]
    fn retarget_missing_reference_is_atomic_and_preserves_alias_and_project() {
        let root = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let base = root.path().to_str().unwrap();
        let original = outside.path().join("Original.vcut");
        let replacement = outside.path().join("Renamed.vcut");
        let invalid = outside.path().join("Invalid.vcut");
        let old = original.to_str().unwrap();
        let new = replacement.to_str().unwrap();
        let mut service = crate::app::project_service::ProjectService::empty();
        service.create_new_at("Interview", &original).unwrap();
        let original_bytes = fs::read(&original).unwrap();
        add_reference(base, &[], old).unwrap();
        let sidecar = root.path().join("Original.vcut.zeter-link");
        let sidecar_before = fs::read(&sidecar).unwrap();
        assert!(retarget_reference(base, &[], "Original.vcut", old, old).is_err());
        fs::rename(&original, &replacement).unwrap();
        fs::write(&invalid, b"not a project").unwrap();
        assert!(retarget_reference(base, &[], "Original.vcut", "stale", new).is_err());
        assert!(retarget_reference(base, &[], "../Original.vcut", old, new).is_err());
        assert!(
            retarget_reference(base, &[], "Original.vcut", old, invalid.to_str().unwrap()).is_err()
        );
        assert!(retarget_reference(base, &[], "Original.vcut", old, old).is_err());
        let internal = root.path().join("Internal.vcut");
        fs::write(&internal, &original_bytes).unwrap();
        assert!(
            retarget_reference(base, &[], "Original.vcut", old, internal.to_str().unwrap())
                .is_err()
        );
        assert_eq!(fs::read(&sidecar).unwrap(), sidecar_before);
        assert_eq!(fs::read(&invalid).unwrap(), b"not a project");
        retarget_reference(base, &[], "Original.vcut", old, new).unwrap();
        let listing = list_folder(base, &[]).unwrap();
        let entry = listing
            .entries
            .iter()
            .find(|e| e.kind == "reference")
            .unwrap();
        assert_eq!(entry.name, "Original.vcut");
        assert_eq!(entry.target_path.as_deref(), Some(new));
        assert_eq!(entry.status, Some("available"));
        let after = fs::read(&sidecar).unwrap();
        assert!(retarget_reference(base, &[], "Original.vcut", old, new).is_err());
        assert_eq!(fs::read(&sidecar).unwrap(), after);
        assert_eq!(fs::read(&replacement).unwrap(), original_bytes);
        assert!(!original.exists());
        assert!(reference_can_follow_folder(&sidecar, root.path()));
        remove_reference(base, &[], "Original.vcut").unwrap();
        assert!(!sidecar.exists());
        assert_eq!(fs::read(&replacement).unwrap(), original_bytes);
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
