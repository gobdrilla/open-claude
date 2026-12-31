//! Abgesicherter Modus: Start ohne Erweiterungen und ohne eigenes Theme-CSS. Ausloeser: `--safe-mode`, unter Windows gedrueckte
//! Umschalttaste beim Start, oder ein Neustart aus der App. Einmal beim Start gesetzt; die Seite bekommt den Stand vor dem ersten
//! Bild (lib.rs, js_init_script), plugins::serve lehnt dann alles ab.

use std::sync::atomic::{AtomicBool, Ordering};

static SAFE: AtomicBool = AtomicBool::new(false);
/// Vom Neustart an den naechsten Prozess: "1" abgesichert, "0" normal (auch wenn `--safe-mode` in den Argumenten steht).
const ENV: &str = "OCUI_SAFE";

pub fn on() -> bool {
    SAFE.load(Ordering::Relaxed)
}

fn wanted(env: Option<&str>, mut args: impl Iterator<Item = String>, shift: bool) -> bool {
    match env {
        Some(v) => v == "1",
        None => shift || args.any(|a| a == "--safe-mode"),
    }
}

#[cfg(windows)]
fn shift_down() -> bool {
    #[link(name = "user32")]
    extern "system" {
        fn GetAsyncKeyState(key: i32) -> i16;
    }
    const VK_SHIFT: i32 = 0x10;
    // SAFETY: reine Abfrage ohne Zeiger.
    unsafe { GetAsyncKeyState(VK_SHIFT) < 0 }
}

#[cfg(not(windows))]
fn shift_down() -> bool {
    false
}

/// Ganz am Anfang von run(), vor allen Threads (remove_var).
pub fn init() {
    let env = std::env::var(ENV).ok();
    // Nicht an Terminals und spaetere Starts vererben.
    std::env::remove_var(ENV);
    SAFE.store(wanted(env.as_deref(), std::env::args().skip(1), shift_down()), Ordering::Relaxed);
}

/// App neu starten, `safe` = abgesichert. Die Rueckfrage (Sitzungen, Ungespeichertes) stellt vorher die Seite.
#[tauri::command]
pub fn app_restart(app: tauri::AppHandle, safe: bool) {
    std::env::set_var(ENV, if safe { "1" } else { "0" });
    // Ueber RunEvent::Exit: Kindprozesse enden, und Single-Instance gibt seine Sperre frei.
    app.request_restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ausloeser() {
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>().into_iter();
        assert!(!wanted(None, args(&[]), false));
        assert!(wanted(None, args(&["--safe-mode"]), false));
        assert!(wanted(None, args(&[]), true));
        assert!(wanted(Some("1"), args(&[]), false));
        // "Normal neu starten" gewinnt gegen die geerbten Argumente.
        assert!(!wanted(Some("0"), args(&["--safe-mode"]), true));
    }
}
