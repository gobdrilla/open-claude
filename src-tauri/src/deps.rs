//! Voraussetzungen, beim Start geprueft: claude ueberall, Git unter Windows. Fehlt etwas, bietet die
//! Titelleiste die Installation an (offizieller Claude-Installer, Git per winget).

use std::path::{Path, PathBuf};
use std::process::Stdio;

pub(crate) fn on_path(name: &str) -> bool {
    which(name).is_some()
}

/// Dateinamen, unter denen ein Programm liegen kann: Windows `<name>.exe/.cmd/.bat`, mit Endung nur der Name selbst.
pub(crate) fn exe_names(name: &str, windows: bool) -> Vec<String> {
    const EXTS: [&str; 3] = [".exe", ".cmd", ".bat"];
    let lower = name.to_ascii_lowercase();
    if !windows || EXTS.iter().any(|e| lower.ends_with(e)) {
        vec![name.into()]
    } else {
        EXTS.iter().map(|e| format!("{name}{e}")).collect()
    }
}

/// Programm in einem Ordner (Windows mit Endung).
pub(crate) fn exe_in(dir: &Path, name: &str) -> Option<PathBuf> {
    exe_names(name, cfg!(windows)).into_iter().map(|n| dir.join(n)).find(|p| p.is_file())
}

/// Voller Pfad eines Programms aus PATH (Windows auch .exe/.cmd/.bat).
pub(crate) fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path).find_map(|d| exe_in(&d, name))
}

/// Ziel des nativen Installers, auch bevor PATH es kennt.
fn local_claude() -> PathBuf {
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    PathBuf::from(home).join(".local").join("bin").join(format!("claude{}", std::env::consts::EXE_SUFFIX))
}

/// claude aus PATH oder vom nativen Installer (~/.local/bin), auch ohne PATH-Eintrag.
pub(crate) fn claude_bin() -> Option<PathBuf> {
    which("claude").or_else(|| Some(local_claude()).filter(|p| p.is_file()))
}

#[tauri::command]
pub fn deps_missing() -> Vec<&'static str> {
    // Git zuerst: Claude Code braucht unter Windows die Git-Bash.
    let mut out = Vec::new();
    if cfg!(windows) && !on_path("git") {
        out.push("git");
    }
    if !on_path("claude") && !local_claude().is_file() {
        out.push("claude");
    }
    out
}

/// Haelt Claude Code aktuell, auch wenn gerade keine Sitzung laeuft (claude aktualisiert sich sonst nur
/// selbst, solange es offen ist): `claude update` beim Start und alle 6 h, solange die App (auch im Tray) laeuft.
/// DISABLE_AUTOUPDATER respektiert claudes eigenen Schalter.
pub(crate) fn auto_update() {
    if std::env::var_os("DISABLE_AUTOUPDATER").is_some() {
        return;
    }
    std::thread::spawn(|| loop {
        if let Some(claude) = which("claude").or_else(|| Some(local_claude()).filter(|p| p.is_file())) {
            // Fehler (offline, npm-Installation ohne Rechte) still: naechster Versuch in 6 h.
            let _ = crate::quiet(&claude.to_string_lossy()).arg("update").stdin(Stdio::null()).output();
        }
        std::thread::sleep(std::time::Duration::from_secs(6 * 3600));
    });
}

#[tauri::command]
pub async fn deps_install(name: String) -> Result<String, String> {
    crate::git::blocking(move || install(&name)).await
}

fn install(name: &str) -> Result<String, String> {
    let (prog, args, manual): (&str, &[&str], &str) = match (name, cfg!(windows)) {
        ("claude", true) => (
            "powershell",
            &["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://claude.ai/install.ps1 | iex"],
            "irm https://claude.ai/install.ps1 | iex",
        ),
        ("claude", false) => (
            "bash",
            // pipefail: ohne curl oder bei Netzfehler bekaeme bash leere Eingabe und meldete trotzdem Erfolg.
            &["-c", "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash"],
            "curl -fsSL https://claude.ai/install.sh | bash",
        ),
        ("git", true) => (
            "winget",
            &["install", "--id", "Git.Git", "-e", "--silent", "--accept-package-agreements", "--accept-source-agreements"],
            "https://git-scm.com",
        ),
        _ => return Err(tr!("Unbekannte Abhängigkeit: {name}", "Unknown dependency: {name}")),
    };
    let fail = |why: String| tr!("{name} nicht installiert ({why}). Von Hand: {manual}", "{name} not installed ({why}). Manually: {manual}");
    let out = crate::quiet(prog)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| fail(e.to_string()))?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let tail = text.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("").to_string();
    if !out.status.success() {
        return Err(fail(tail));
    }
    #[cfg(windows)]
    refresh_path();
    Ok(tail)
}

/// Installer tragen sich nur in den Registry-PATH ein. Ohne Auffrischen faenden Terminal und Git-Ansicht
/// das Neue erst nach einem Neustart der App (auch relaunch erbt die alte Umgebung).
#[cfg(windows)]
fn refresh_path() {
    let script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; \
        [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')";
    let Ok(out) = crate::quiet("powershell").args(["-NoProfile", "-Command", script]).stdin(Stdio::null()).output() else {
        return;
    };
    let mut path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    // Nur im Prozess gesetzte Eintraege (Launcher, `tauri dev`) behalten, hinten angehaengt.
    let old = std::env::var("PATH").unwrap_or_default();
    for d in old.split(';').filter(|d| !d.trim().is_empty()) {
        if !path.split(';').any(|p| p.trim_end_matches('\\').eq_ignore_ascii_case(d.trim_end_matches('\\'))) {
            path = format!("{path};{d}");
        }
    }
    // Unter Windows ist set_var threadsicher (die Win32-Umgebung hat ein eigenes Lock).
    if out.status.success() && path.len() > 1 {
        std::env::set_var("PATH", path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn programmnamen_mit_und_ohne_endung() {
        assert_eq!(exe_names("node", true), ["node.exe", "node.cmd", "node.bat"]);
        // Mit Endung (auch gross geschrieben) kein zweites Anhaengen: node.exe.exe gibt es nicht.
        assert_eq!(exe_names("node.exe", true), ["node.exe"]);
        assert_eq!(exe_names("Tool.CMD", true), ["Tool.CMD"]);
        assert_eq!(exe_names("node", false), ["node"]);
    }
}
