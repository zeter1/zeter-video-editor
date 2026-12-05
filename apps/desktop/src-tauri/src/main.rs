#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod contracts;
mod diagnostics;
mod error;
mod ipc;
mod loudness_ipc;
mod preview_composite;
mod preview_stream;
mod project_library;
mod project_relocation;
mod project_thumbnail;
mod runtime_manifest;
mod short_face_ipc;
mod transcription_ipc;
mod update;
mod waveform_ipc;

use tauri::Manager;

#[cfg(test)]
mod task10_tests;
#[cfg(test)]
mod task15_tests;
#[cfg(test)]
mod task16_tests;
#[cfg(test)]
mod task17_tests;
#[cfg(test)]
mod task18_tests;
#[cfg(test)]
mod task19_tests;

fn main() {
    let builder = tauri::Builder::default();
    // The debug E2E byte-starvation fixture deliberately delays real range
    // responses. Serve on worker threads so stalled file IO cannot block the
    // editor's WebView event loop; release builds retain the existing handler.
    #[cfg(debug_assertions)]
    let builder = builder.register_asynchronous_uri_scheme_protocol(
        "zeter-media",
        |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            std::thread::spawn(move || {
                responder.respond(preview_stream::serve(&app, request));
            });
        },
    );
    #[cfg(not(debug_assertions))]
    let builder = builder.register_uri_scheme_protocol("zeter-media", |ctx, request| {
        preview_stream::serve(ctx.app_handle(), request)
    });

    builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .manage(app::AppState::new())
        .setup(|app| {
            let log_dir = app.path().app_log_dir()?;
            diagnostics::logging::init_local_logging(&log_dir)?;

            match runtime_manifest::validate_managed_runtime() {
                Ok(runtime) => {
                    app.manage(runtime.clone());
                    tracing::info!(
                        event = "managed_runtime_validated",
                        app_version = %runtime.manifest.app.version,
                        app_build = %runtime.manifest.app.build,
                        ffmpeg_build = %runtime.manifest.ffmpeg.build_identity,
                        ffprobe_build = %runtime.manifest.ffprobe.build_identity,
                        whisper_cli_build = %runtime.manifest.whisper_cli.build_identity,
                        ai_worker_build = %runtime.manifest.ai_worker.build_identity,
                        ai_worker_protocol = runtime.manifest.ai_worker.protocol_version,
                    );
                }
                Err(error) => {
                    tracing::error!(
                        event = "managed_runtime_validation_failed",
                        component = "runtime",
                        operation = "startup_validation",
                        technical_detail = %error,
                    );
                    return Err(Box::new(error));
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ipc::export_support_bundle,
            ipc::project_new,
            ipc::project_open,
            ipc::project_open_with_relink,
            ipc::write_recovery_snapshot,
            ipc::get_recovery_candidates,
            ipc::project_open_recovery,
            ipc::project_save,
            ipc::project_snapshot,
            project_library::project_library_list,
            project_library::project_library_create_folder,
            project_library::project_library_add_reference,
            project_library::project_library_remove_reference,
            project_library::project_library_retarget_reference,
            project_library::project_library_create_project,
            project_library::project_library_inspect,
            project_thumbnail::project_library_thumbnail,
            project_library::project_library_relocate,
            project_library::project_library_close,
            project_library::project_library_read_state,
            project_library::project_library_write_state,
            waveform_ipc::get_audio_waveform,
            loudness_ipc::analyze_audio_loudness,
            short_face_ipc::detect_short_face,
            preview_composite::request_preview_chunk,
            preview_composite::request_short_preview_chunk,
            preview_composite::validate_short_preview_chunk,
            preview_composite::cancel_preview_chunk,
            transcription_ipc::start_transcription,
            transcription_ipc::get_transcription_result,
            transcription_ipc::apply_transcription,
            ipc::execute_edit_command,
            ipc::undo,
            ipc::redo,
            ipc::import_media,
            ipc::import_media_path,
            ipc::create_short_from_candidate,
            ipc::start_export_mp4,
            ipc::list_export_tasks,
            ipc::open_export_window,
            ipc::start_job,
            ipc::cancel_job,
            ipc::get_job_state,
        ])
        .run(tauri::generate_context!())
        .expect("Zeter Video Editor failed to initialize");
}
