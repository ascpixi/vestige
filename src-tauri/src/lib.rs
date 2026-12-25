use tauri::Manager;

mod vst;

pub use vst::run_scanner_if_requested;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            vst::init(app.handle())?;
            Ok(())
        })
        .on_page_load(|webview, payload| {
            // Plugins loaded by the previous page can't be reached anymore.
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                vst::unload_all(webview.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            vst::vst_bridge,
            vst::vst_find_plugins,
            vst::vst_load,
            vst::vst_unload,
            vst::vst_parameters,
            vst::vst_parameter_text,
            vst::vst_parameter_values,
            vst::vst_edit_parameter,
            vst::vst_get_state,
            vst::vst_set_state,
            vst::vst_activate,
            vst::vst_show_editor,
            vst::vst_place_editor,
            vst::vst_capture_editor,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
