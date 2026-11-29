#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Manager, State, WebviewWindow, WindowEvent};

mod desktop_files;

#[derive(Default)]
struct DesktopCloseState(AtomicBool);

#[cfg(windows)]
fn prepare_portable_environment() {
    use std::{
        env, fs,
        os::windows::process::CommandExt,
        process::{Command, Stdio},
    };

    let Ok(executable) = env::current_exe() else {
        return;
    };
    let Some(directory) = executable.parent() else {
        return;
    };
    let runtime = directory.join("WebView2Runtime");
    if !runtime.join("msedgewebview2.exe").is_file() {
        return;
    }
    if runtime.to_string_lossy().starts_with(r"\\") {
        eprintln!("portable WebView2 runtime does not support network paths");
        return;
    }

    env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", &runtime);
    env::set_var(
        "WEBVIEW2_USER_DATA_FOLDER",
        directory.join("app-data/WebView2"),
    );

    let app_data = directory.join("app-data");
    if fs::create_dir_all(&app_data).is_ok() {
        env::set_var("APPDATA", &app_data);
        env::set_var("LOCALAPPDATA", &app_data);
    }

    // Fixed Runtime v120+ requires these ACLs for the app-container renderer on Windows 10.
    for sid in ["*S-1-15-2-2", "*S-1-15-2-1"] {
        let _ = Command::new("icacls")
            .arg(&runtime)
            .arg("/grant")
            .arg(format!("{sid}:(OI)(CI)(RX)"))
            .creation_flags(0x0800_0000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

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
    #[cfg(windows)]
    prepare_portable_environment();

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
