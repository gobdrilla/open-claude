//! <App-Daten>/keybindings.json: eigene Tastenbelegung des Users, roh gelesen und geschrieben (Pruefung in keys.logic.ts).
//! Nur hier: kein Projektordner und kein Manifest liefert Regeln, die Datei-API ist fuer sie gesperrt (files.rs).

use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::Manager;

const LIMIT: usize = 64 * 1024;

fn file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("keybindings.json"))
}

fn too_big() -> String {
    tr!("keybindings.json ist größer als 64 KB", "keybindings.json is larger than 64 KB")
}

/// Fehlend = "".
fn read(file: &Path) -> Result<String, String> {
    let mut text = String::new();
    match std::fs::File::open(file) {
        Ok(f) => f.take(LIMIT as u64 + 1).read_to_string(&mut text).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(e) => return Err(e.to_string()),
    };
    if text.len() > LIMIT {
        return Err(too_big());
    }
    Ok(text)
}

/// Schreibt nur, wenn die Datei seit dem Lesen unveraendert ist (expected).
fn write(file: &Path, text: &str, expected: &str) -> Result<(), String> {
    // Fester Temp-Name, damit er in der Sperrliste stehen kann; darum nacheinander.
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if text.len() > LIMIT {
        return Err(too_big());
    }
    if read(file)? != expected {
        return Err(tr!("keybindings.json wurde inzwischen geändert", "keybindings.json has changed in the meantime"));
    }
    std::fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, text).and_then(|()| std::fs::rename(&tmp, file)).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

#[tauri::command]
pub async fn keys_read(app: tauri::AppHandle) -> Result<String, String> {
    let file = file(&app)?;
    crate::git::blocking(move || read(&file)).await
}

#[tauri::command]
pub async fn keys_write(app: tauri::AppHandle, text: String, expected: String) -> Result<(), String> {
    let file = file(&app)?;
    crate::git::blocking(move || write(&file, &text, &expected)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schreibt_nur_unveraendert() {
        let t = crate::test_util::Tmp::new("keys");
        let f = t.join("data/keybindings.json");
        assert_eq!(read(&f).unwrap(), "");
        write(&f, "[]", "").unwrap();
        assert!(write(&f, "[1]", "").is_err(), "veralteter Stand");
        write(&f, "[2]", "[]").unwrap();
        assert_eq!(read(&f).unwrap(), "[2]");
        assert!(write(&f, &" ".repeat(LIMIT + 1), "[2]").is_err());
        std::fs::write(&f, " ".repeat(LIMIT + 1)).unwrap();
        assert!(read(&f).is_err());
    }
}
