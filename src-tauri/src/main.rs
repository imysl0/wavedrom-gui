#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Manager, State, WebviewWindow, WindowEvent};

mod desktop_files;

#[derive(Default)]
struct DesktopCloseState(AtomicBool);

#[tauri::command]
fn set_window_title(window: WebviewWindow, title: String) -> Result<(), String> {
    window
        .set_title(&title)
        .map_err(|error| format!("更新窗口标题失败：{error}"))
}

#[tauri::command]
fn close_window(window: WebviewWindow, state: State<'_, DesktopCloseState>) -> Result<(), String> {
    state.0.store(true, Ordering::Relaxed);
    if let Err(error) = window.close() {
        state.0.store(false, Ordering::Relaxed);
        return Err(format!("关闭窗口失败：{error}"));
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(DesktopCloseState::default())
        .invoke_handler(tauri::generate_handler![
            desktop_files::open_document,
            desktop_files::choose_save_document,
            desktop_files::save_document,
            set_window_title,
            close_window,
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window
                    .state::<DesktopCloseState>()
                    .0
                    .load(Ordering::Relaxed)
                {
                    return;
                }
                api.prevent_close();
                if let Some(webview) = window.app_handle().get_webview_window(window.label()) {
                    if let Err(error) = webview.eval("window.__wdDesktopRequestClose?.();") {
                        eprintln!("failed to request desktop close confirmation: {error}");
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("failed to run WaveDrom GUI desktop client");
}
