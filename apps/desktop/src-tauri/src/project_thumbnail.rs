//! Optional read-only source-frame cards for saved projects. The active
//! project, timeline state and original media are never mutated.
use crate::{
    project_library::{is_reparse, safe_absolute},
    runtime_manifest::ValidatedRuntime,
};
use editor_core::{ClipKind, MediaRef, Project, TimeUs, TrackKind};
use media_engine::{
    ManagedRuntime,
    cache_key::{CacheArtifactKind, source_cache_key},
    thumbnail::render_project_thumbnail,
};
use std::{
    collections::VecDeque,
    fs::{self, Metadata},
    path::{Component, Path, PathBuf},
    sync::Mutex,
    time::SystemTime,
};
use tauri::Manager;

const CACHE_LIMIT: usize = 32;
type CacheKey = (String, i64, SystemTime);
static CACHE: Mutex<VecDeque<(CacheKey, Vec<u8>)>> = Mutex::new(VecDeque::new());

fn ordinary_local(path: &Path) -> Option<Metadata> {
    if !safe_absolute(path) || path.as_os_str().to_string_lossy().len() > 4096 {
        return None;
    }
    let parents: Vec<_> = path.parent()?.ancestors().collect();
    for parent in parents.into_iter().rev() {
        let meta = fs::symlink_metadata(parent).ok()?;
        if !meta.is_dir() || is_reparse(&meta) {
            return None;
        }
    }
    let meta = fs::symlink_metadata(path).ok()?;
    (meta.is_file() && !is_reparse(&meta)).then_some(meta)
}

fn relative_path(base: &Path, relative: &str) -> Option<PathBuf> {
    let mut result = base.to_owned();
    for component in Path::new(relative).components() {
        match component {
            Component::Normal(name) => result.push(name),
            Component::CurDir => {}
            Component::ParentDir if result.pop() => {}
            _ => return None,
        }
    }
    Some(result)
}

fn candidate(project: &Project) -> Option<(&MediaRef, TimeUs)> {
    for sequence in &project.sequences {
        let clip = sequence
            .tracks
            .iter()
            .filter(|track| {
                !track.hidden && matches!(track.kind, TrackKind::Video | TrackKind::Overlay)
            })
            .flat_map(|track| track.clips.iter())
            .filter(|clip| {
                matches!(clip.kind, ClipKind::Video | ClipKind::Image)
                    && clip.transform.opacity > 0.0
            })
            .min_by_key(|clip| clip.timeline_start);
        if let Some(clip) = clip {
            let media = project
                .media
                .iter()
                .find(|media| Some(media.id) == clip.media_id)?;
            let at = if clip.kind == ClipKind::Image {
                TimeUs::new(0).ok()?
            } else {
                clip.source_in
            };
            return Some((media, at));
        }
    }
    None
}

fn media_source(media: &MediaRef, project: &Path) -> Option<(MediaRef, Metadata)> {
    let mut paths = vec![PathBuf::from(&media.absolute_path)];
    if let Some(relative) = &media.project_relative_path {
        if let Some(path) = relative_path(project.parent()?, relative) {
            paths.push(path);
        }
    }
    for path in paths {
        let Some(meta) = ordinary_local(&path) else {
            continue;
        };
        if meta.len() != media.file_size {
            continue;
        }
        let mut resolved = media.clone();
        resolved.absolute_path = path.to_str()?.into();
        return Some((resolved, meta));
    }
    None
}

fn unchanged(path: &Path, expected: &Metadata) -> bool {
    ordinary_local(path).is_some_and(|meta| {
        meta.len() == expected.len() && meta.modified().ok() == expected.modified().ok()
    })
}

fn thumbnail(path: &Path, runtime: &ManagedRuntime) -> Option<Vec<u8>> {
    // At most one decode globally, including a direct IPC caller; no queue of
    // expensive work. The UI schedules its own visible cards sequentially.
    let mut cache = CACHE.try_lock().ok()?;
    if !path.extension()?.to_str()?.eq_ignore_ascii_case("vcut") {
        return None;
    }
    let project_meta = ordinary_local(path)?;
    if project_meta.len() > 64 * 1024 * 1024 {
        return None;
    }
    let (loaded, _) = crate::project_relocation::read_project(path).ok()?;
    let (media, at) = candidate(&loaded.project)?;
    let (media, source_meta) = media_source(media, path)?;
    let source = Path::new(&media.absolute_path);
    let key = (
        source_cache_key(
            &media,
            CacheArtifactKind::Thumbnail,
            &runtime.build_identity,
        )
        .as_str()
        .to_owned(),
        at.get(),
        source_meta.modified().ok()?,
    );
    if !unchanged(path, &project_meta) || !unchanged(source, &source_meta) {
        return None;
    }
    if let Some(index) = cache.iter().position(|(existing, _)| existing == &key) {
        let entry = cache.remove(index)?;
        let bytes = entry.1.clone();
        cache.push_front(entry);
        return Some(bytes);
    }
    let bytes = render_project_thumbnail(runtime, &media, at)?;
    if !unchanged(path, &project_meta) || !unchanged(source, &source_meta) {
        return None;
    }
    cache.push_front((key, bytes.clone()));
    cache.truncate(CACHE_LIMIT);
    Some(bytes)
}

#[tauri::command]
pub async fn project_library_thumbnail(
    window: tauri::WebviewWindow,
    path: String,
) -> Result<Option<Vec<u8>>, String> {
    if window.label() != "main" {
        return Err("Only the main window can request project thumbnails".into());
    }
    let runtime = window.state::<ValidatedRuntime>();
    let managed = ManagedRuntime::new(
        runtime.ffmpeg_path.clone(),
        runtime.ffprobe_path.clone(),
        runtime.manifest.ffmpeg.build_identity.clone(),
    );
    tauri::async_runtime::spawn_blocking(move || thumbnail(Path::new(&path), &managed))
        .await
        .map_err(|_| "Thumbnail worker stopped".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_non_project_and_missing_files_and_normalizes_relative_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = ManagedRuntime::from_dir(dir.path(), "missing-runtime");
        let project = dir.path().join("missing.vcut");
        assert!(thumbnail(&project, &runtime).is_none());
        let non_project = dir.path().join("other.txt");
        fs::write(&non_project, b"not a project").unwrap();
        assert!(thumbnail(&non_project, &runtime).is_none());
        assert_eq!(
            relative_path(&dir.path().join("nested"), "../other.txt"),
            Some(non_project)
        );
        assert!(relative_path(dir.path(), "C:\\absolute.mp4").is_none());
    }
}
