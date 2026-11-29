use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
use tauri::{WebviewWindow, Wry};
use tauri_plugin_dialog::DialogExt;

static SAVE_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenedDocument {
    path: String,
    name: String,
    data_base64: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedDocument {
    path: String,
    name: String,
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn open_document(window: WebviewWindow) -> Result<Option<OpenedDocument>, String> {
    let selected = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("打开 WaveDrom 文件")
        .add_filter("WaveDrom 文件", &["json", "svg", "png"])
        .add_filter("所有文件", &["*"])
        .blocking_pick_file();

    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected
        .into_path()
        .map_err(|error| format!("无法访问所选文件：{error}"))?;
    let data =
        fs::read(&path).map_err(|error| format!("读取文件失败：{}：{error}", path.display()))?;
    let name = file_name(&path);
    let data_base64 = STANDARD.encode(data);

    Ok(Some(OpenedDocument {
        path: path.to_string_lossy().into_owned(),
        name,
        data_base64,
    }))
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn choose_save_document(
    window: WebviewWindow,
    current_path: Option<String>,
    default_name: String,
) -> Result<Option<SavedDocument>, String> {
    let default_name = safe_file_name(&default_name);
    let Some(mut path) = choose_save_path(&window, &default_name, current_path.as_deref(), false)?
    else {
        return Ok(None);
    };
    add_default_extension(&mut path, &default_name);
    Ok(Some(SavedDocument {
        path: path.to_string_lossy().into_owned(),
        name: file_name(&path),
    }))
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn save_document(
    window: WebviewWindow,
    current_path: Option<String>,
    default_name: String,
    data_base64: String,
    save_as: bool,
) -> Result<Option<SavedDocument>, String> {
    let data = STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|error| format!("待保存内容编码无效：{error}"))?;
    let default_name = safe_file_name(&default_name);

    let existing_path = if save_as {
        None
    } else {
        current_path
            .as_deref()
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
    };
    let path = match existing_path {
        Some(path) => Some(path),
        None => choose_save_path(&window, &default_name, current_path.as_deref(), true)?,
    };

    let Some(mut path) = path else {
        return Ok(None);
    };
    add_default_extension(&mut path, &default_name);
    write_document(&path, &data)?;

    Ok(Some(SavedDocument {
        path: path.to_string_lossy().into_owned(),
        name: file_name(&path),
    }))
}

fn choose_save_path(
    window: &WebviewWindow<Wry>,
    default_name: &str,
    current_path: Option<&str>,
    include_extra_formats: bool,
) -> Result<Option<PathBuf>, String> {
    let mut dialog = window
        .dialog()
        .file()
        .set_parent(window)
        .set_title("保存 WaveDrom 文件")
        .set_file_name(default_name);

    let extension = Path::new(default_name)
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase);
    let mut filters = vec![
        ("WaveJSON", vec!["json"]),
        ("SVG 图像", vec!["svg"]),
        ("PNG 图像", vec!["png"]),
    ];
    if include_extra_formats {
        filters.push(("draw.io 图表", vec!["drawio"]));
        filters.push(("Excalidraw 图表", vec!["excalidraw"]));
    }
    if let Some(preferred) = filters
        .iter()
        .position(|(_, extensions)| extensions[0] == extension.as_deref().unwrap_or_default())
    {
        filters.swap(0, preferred);
    }
    for (name, extensions) in filters {
        dialog = dialog.add_filter(name, &extensions);
    }
    let mut dialog = dialog.add_filter("所有文件", &["*"]);

    if let Some(parent) = current_path.and_then(|path| Path::new(path).parent()) {
        dialog = dialog.set_directory(parent);
    }

    dialog
        .blocking_save_file()
        .map(|selected| {
            selected
                .into_path()
                .map_err(|error| format!("无法访问保存位置：{error}"))
        })
        .transpose()
}

fn write_document(path: &Path, data: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let sequence = SAVE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temporary = parent.join(format!(
        ".wavedrom-gui-{}-{sequence}.tmp",
        std::process::id()
    ));

    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| format!("创建临时文件失败：{}：{error}", temporary.display()))?;
        file.write_all(data)
            .and_then(|_| file.sync_all())
            .map_err(|error| format!("写入文件失败：{}：{error}", path.display()))?;
        drop(file);

        if let Ok(metadata) = fs::metadata(path) {
            fs::set_permissions(&temporary, metadata.permissions())
                .map_err(|error| format!("设置文件权限失败：{}：{error}", path.display()))?;
        }
        fs::rename(&temporary, path)
            .map_err(|error| format!("替换文件失败：{}：{error}", path.display()))?;
        Ok(())
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("document")
        .to_owned()
}

fn safe_file_name(input: &str) -> String {
    Path::new(input)
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::trim)
        .filter(|name| !name.is_empty() && *name != "." && *name != "..")
        .unwrap_or("wavedrom_gui.json")
        .to_owned()
}

fn add_default_extension(path: &mut PathBuf, default_name: &str) {
    if path.extension().is_some() {
        return;
    }
    let Some(extension) = Path::new(default_name)
        .extension()
        .and_then(|ext| ext.to_str())
    else {
        return;
    };
    let mut value = path.clone().into_os_string();
    value.push(format!(".{extension}"));
    *path = PathBuf::from(value);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_cannot_escape_the_save_directory() {
        assert_eq!(safe_file_name("..\\outside.json"), "outside.json");
        assert_eq!(safe_file_name("folder/chart.json"), "chart.json");
        assert_eq!(safe_file_name("   "), "wavedrom_gui.json");
    }

    #[test]
    fn missing_extensions_use_the_suggested_extension() {
        let mut path = PathBuf::from("D:/tmp/chart");
        add_default_extension(&mut path, "chart.json");
        assert_eq!(path, PathBuf::from("D:/tmp/chart.json"));

        let mut path = PathBuf::from("D:/tmp/chart.custom");
        add_default_extension(&mut path, "chart.json");
        assert_eq!(path, PathBuf::from("D:/tmp/chart.custom"));
    }

    #[test]
    fn saves_replace_the_destination_and_remove_temporary_files() {
        let directory = std::env::temp_dir().join(format!(
            "wavedrom-gui-test-{}-{}",
            std::process::id(),
            SAVE_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&directory).unwrap();
        let path = directory.join("chart.json");
        fs::write(&path, b"old").unwrap();

        write_document(&path, b"new").unwrap();

        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
        fs::remove_dir_all(directory).unwrap();
    }
}
