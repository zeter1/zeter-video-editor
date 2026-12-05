use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

use editor_core::{MediaRef, TimeUs};
use job_system::JobContext;

use crate::{
    ManagedRuntime, MediaError,
    process::{ProcessSpec, run},
};

pub fn build_thumbnail_spec(
    runtime: &ManagedRuntime,
    _context: &JobContext,
    media: &MediaRef,
    at: TimeUs,
    output: &Path,
) -> ProcessSpec {
    ProcessSpec::new(&runtime.ffmpeg_path)
        .arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-y")
        .arg("-ss")
        .arg(format!("{:.6}", at.get() as f64 / 1_000_000.0))
        .arg("-i")
        .arg(&media.absolute_path)
        .arg("-frames:v")
        .arg("1")
        .arg("-vf")
        .arg("scale=640:360:force_original_aspect_ratio=decrease")
        .arg("-q:v")
        .arg("2")
        .arg(output.as_os_str())
}

pub fn generate_thumbnail(
    runtime: &ManagedRuntime,
    context: &JobContext,
    media: &MediaRef,
    at: TimeUs,
    output: &Path,
) -> Result<PathBuf, MediaError> {
    ensure_parent(output)?;
    run(&build_thumbnail_spec(runtime, context, media, at, output))?;
    lookup_thumbnail(output)?.ok_or_else(|| MediaError::InvalidCacheArtifact {
        artifact: "thumbnail",
        path: output.to_path_buf(),
    })
}

/// Decode one bounded source frame through the managed FFmpeg runtime. No
/// temporary output file, no shell, and no network/nested playlist input.
pub fn render_project_thumbnail(
    runtime: &ManagedRuntime,
    media: &MediaRef,
    at: TimeUs,
) -> Option<Vec<u8>> {
    use std::{
        process::{Command, Stdio},
        time::{Duration, Instant},
    };
    const MAX: u64 = 256 * 1024;
    let mut command = Command::new(&runtime.ffmpeg_path);
    command.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "1",
        "-protocol_whitelist", "file",
        "-format_whitelist", "mov,matroska,webm,avi,mpegts,mpeg,flv,asf,ogg,png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,gif,tiff_pipe",
        "-ss", &format!("{:.6}", at.get() as f64 / 1_000_000.0), "-i"])
        .arg(&media.absolute_path)
        .args(["-map", "0:v:0", "-an", "-sn", "-dn", "-frames:v", "1",
            "-filter_threads", "1", "-vf", "scale=640:360:force_original_aspect_ratio=decrease",
            "-threads", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "pipe:1"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().ok()?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.take(MAX + 1).read_to_end(&mut bytes).ok()?;
        Some(bytes)
    });
    let deadline = Instant::now() + Duration::from_secs(8);
    let success = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };
    let bytes = reader.join().ok()??;
    (success
        && bytes.len() <= MAX as usize
        && bytes.starts_with(&[255, 216, 255])
        && bytes.ends_with(&[255, 217]))
    .then_some(bytes)
}

pub fn lookup_thumbnail(path: &Path) -> Result<Option<PathBuf>, MediaError> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(source) => {
            return Err(MediaError::CacheIo {
                path: path.to_path_buf(),
                source,
            });
        }
    };

    let mut prefix = [0_u8; 3];
    match file.read_exact(&mut prefix) {
        Ok(()) if prefix == [0xff, 0xd8, 0xff] => Ok(Some(path.to_path_buf())),
        Ok(()) => Ok(None),
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => Ok(None),
        Err(source) => Err(MediaError::CacheIo {
            path: path.to_path_buf(),
            source,
        }),
    }
}

fn ensure_parent(path: &Path) -> Result<(), MediaError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|source| MediaError::CacheIo {
            path: parent.to_path_buf(),
            source,
        })?;
    }
    Ok(())
}
