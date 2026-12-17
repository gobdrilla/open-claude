//! Beenden der App mit Rueckfrage bei laufenden Sitzungen oder ungespeicherten Aenderungen.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// Der Editor hat ungespeicherte Aenderungen; das Frontend haelt es aktuell.
static DIRTY: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn editor_dirty(dirty: bool) {
    DIRTY.store(dirty, Ordering::Relaxed);
}

/// Quit without asking again: the frontend already asked in its own dialog where Cancel has the focus
/// (Esc on the start page, +page.svelte closeWindow; "quit-ask" from quit). The native one preselects Quit.
#[tauri::command]
pub fn quit_now(app: tauri::AppHandle) {
    app.exit(0);
}

/// What quitting would lose, one line each; empty: quit right away.
fn losses(dirty: bool, sessions: usize) -> String {
    let mut lines = Vec::new();
    if sessions == 1 {
        lines.push(tr!("1 laufende Claude-Sitzung wird beendet.", "1 running Claude session will be ended."));
    } else if sessions > 1 {
        lines.push(tr!("{sessions} laufende Claude-Sitzungen werden beendet.", "{sessions} running Claude sessions will be ended."));
    }
    if dirty {
        lines.push(tr!("Ungespeicherte Änderungen im Editor gehen verloren.", "Unsaved changes in the editor will be lost."));
    }
    lines.join("\n")
}

/// Beendet die App; bei laufenden Sitzungen oder ungespeicherten Aenderungen erst nach Rueckfrage.
/// Covers every way out: window close (also the native macOS button and Alt+F4), Cmd+Q, the tray menu.
/// Nicht blockierend: beide Aufrufer laufen auf dem Haupt-Thread, dort wuerde ein blockierender Dialog haengen.
pub fn quit(app: &tauri::AppHandle) {
    let lost = losses(DIRTY.load(Ordering::Relaxed), app.state::<crate::pty::Ptys>().count());
    if lost.is_empty() {
        return app.exit(0);
    }
    // Aus dem Tray heraus ist das Fenster versteckt: zeigen, worum es geht.
    crate::reopen(app);
    // The app's own dialog (+page.svelte, "quit-ask"), it answers with quit_now; native only without a window.
    if let Some(w) = app.get_webview_window("main") {
        if w.emit("quit-ask", &lost).is_ok() {
            return;
        }
    }
    let dialog = app
        .dialog()
        .message(lost)
        .title(tr!("L'Atelier de Claude beenden?", "Quit L'Atelier de Claude?"))
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(tr!("Beenden", "Quit"), tr!("Abbrechen", "Cancel")));
    let app = app.clone();
    dialog.show(move |ok| {
        if ok {
            app.exit(0);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn beenden_fragt_bei_sitzungen_und_ungespeichertem() {
        assert_eq!(losses(false, 0), "");
        assert_eq!(losses(false, 2), "2 laufende Claude-Sitzungen werden beendet.");
        assert_eq!(losses(true, 1), "1 laufende Claude-Sitzung wird beendet.\nUngespeicherte Änderungen im Editor gehen verloren.");
    }
}
