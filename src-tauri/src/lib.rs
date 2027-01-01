use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WindowEvent};
use walkdir::WalkDir;

// First: tr! is used by the modules below.
#[macro_use]
mod l10n;
// Terminal in der App (ersetzt das externe wt.exe-Fenster).
mod pty;
mod complete;
// GitHub/GitLab: Konten, Repos, PRs, Klonen.
mod forge;
// Neue Repos anlegen (Scaffold, git init, erster Commit).
mod create;
// Git-Client ueber die git-CLI.
mod git;
// Unity-Projekte ueber die unity-CLI.
mod unity;
// Skill-Manager: SKILL.md lesen, settings.local.json schreiben.
mod skills;
mod files;
mod keys;
// Claude-Sessions: IDE-Protokoll (Diffs, Auswahl) und MCP-Server mit Git/GitHub/GitLab-Tools.
mod ide;
// Debug builds: test bridge for scripts/ui.mjs (eval in the webview, no focus needed).
#[cfg_attr(not(debug_assertions), allow(dead_code))]
mod devbridge;
// Wach-Halt bei zugeklapptem Laptop, nur solange Claude arbeitet.
mod awake;
#[cfg(target_os = "macos")]
pub use awake::lid_guard;
// preview-Schema: Projektdateien fuer iframe/img (Plugins).
mod preview;
// Rueckfrage vor dem Beenden (laufende Sitzungen, ungespeicherte Aenderungen).
mod quit;
mod deps;
mod activity;
// Sitzungen eines Projekts wie /resume (Verlauf im Panel, Tab-Titel).
mod history;
mod images;
mod accounts;
mod workflows;
// Sitzung teilen: PTY und Aktivitaets-Panel per iroh an Gaeste.
mod share;
// App extensions (declarative manifests).
mod extensions;
// Plugins API v2: Ordner, Installieren, Schema plugin://.
mod plugins;
// Sicherheitsfragen im eigenen Fenster (Schema ask://) und Fensterbefehle, die nur das eigene Fenster treffen.
mod ask;
// Plugins API v2: Programme starten (ctx.process), Projektfreigaben, Protokoll je Plugin.
mod plugin_proc;
// Erweiterungen pruefen und aus einem Ordner entwickeln.
mod plugin_dev;
// Start ohne Erweiterungen und eigenes Theme.
mod safemode;
// Erlaubnisliste fuer CSS aus Themes.
mod theme_css;
// Plugins API v2: Werkzeuge fuer Claude (contributes.mcpTools), Freigabe je Werkzeug.
mod plugin_mcp;
// Plugins API v2: Installieren aus Git, SHA-Lockdatei, Update-Hinweis, Unicode-Scan, .atelier/plugins.json.
mod plugin_git;
/// Sprachen aus VS-Code-Extensions (.vsix) als deklarative Erweiterung.
mod vsix;
#[cfg(test)]
pub(crate) mod test_util;

#[derive(Serialize)]
struct Repo {
    path: String,
    rel: String,
    branch: String,
    last_commit: String,
    langs: Vec<String>,
    /// Projekttyp (Unity, Tauri, ...), ohne erkannten Typ die Hauptsprache; die Liste zeigt ihn statt der Sprachen.
    kind: Option<String>,
}

/// Sprache an den ueblichen Projektdateien ablesen — ohne den Baum zu durchsuchen.
/// Reihenfolge = Prioritaet; `ext` trifft auf jede Datei mit dieser Endung.
const MARKERS: &[(&str, &str, bool)] = &[
    ("Cargo.toml", "Rust", false),
    ("go.mod", "Go", false),
    ("csproj", "C#", true),
    ("sln", "C#", true),
    ("slnx", "C#", true),
    ("fsproj", "F#", true),
    ("pyproject.toml", "Python", false),
    ("requirements.txt", "Python", false),
    ("setup.py", "Python", false),
    ("pom.xml", "Java", false),
    ("build.gradle", "Java", false),
    ("build.gradle.kts", "Kotlin", false),
    ("composer.json", "PHP", false),
    ("Gemfile", "Ruby", false),
    ("Package.swift", "Swift", false),
    ("CMakeLists.txt", "C++", false),
    ("tsconfig.json", "TypeScript", false),
    ("package.json", "JavaScript", false),
];

/// Projekttyp an Dateien im Root; Reihenfolge = Prioritaet, `ext` wie bei MARKERS.
/// Unity steht nicht hier: braucht Assets/ UND ProjectVersion.txt (unity::is_project).
const KINDS: &[(&str, &str, bool)] = &[
    ("src-tauri", "Tauri", false),
    ("project.godot", "Godot", false),
    ("uproject", "Unreal", true),
    ("pubspec.yaml", "Flutter", false),
    ("next.config.js", "Next.js", false),
    ("next.config.mjs", "Next.js", false),
    ("next.config.ts", "Next.js", false),
    ("nuxt.config.ts", "Nuxt", false),
    ("nuxt.config.js", "Nuxt", false),
    ("svelte.config.js", "SvelteKit", false),
    ("svelte.config.ts", "SvelteKit", false),
    ("angular.json", "Angular", false),
    ("manage.py", "Django", false),
];

fn has(names: &[String], marker: &str, by_ext: bool) -> bool {
    names.iter().any(|n| {
        if by_ext {
            n.rsplit_once('.').is_some_and(|(_, ext)| ext.eq_ignore_ascii_case(marker))
        } else {
            n.eq_ignore_ascii_case(marker)
        }
    })
}

fn kind_in(names: &[String], unity: bool) -> Option<String> {
    if unity {
        return Some("Unity".into());
    }
    KINDS.iter().find(|(m, _, e)| has(names, m, *e)).map(|(_, k, _)| (*k).to_string())
}

fn langs_in(names: &[String]) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for (marker, lang, by_ext) in MARKERS {
        if has(names, marker, *by_ext) && !found.iter().any(|f| f == lang) {
            found.push((*lang).to_string());
        }
    }
    // package.json neben tsconfig.json sagt nichts Neues.
    if found.iter().any(|l| l == "TypeScript") {
        found.retain(|l| l != "JavaScript");
    }
    found.truncate(2);
    found
}

fn read_langs(repo: &Path) -> (Vec<String>, Option<String>) {
    let Ok(entries) = std::fs::read_dir(repo) else {
        return (Vec::new(), None);
    };
    let names: Vec<String> = entries
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    let langs = langs_in(&names);
    let kind = kind_or_lang(&names, &langs, unity::is_project(repo));
    (langs, kind)
}

/// Projekttyp, sonst die Hauptsprache: so laesst sich jedem Projekt per Typ ein Skill-Profil zuordnen (C#, Rust, ...).
fn kind_or_lang(names: &[String], langs: &[String], unity: bool) -> Option<String> {
    kind_in(names, unity).or_else(|| langs.first().cloned())
}

/// Wie dev.bat: %DEV% wenn gesetzt, sonst %USERPROFILE%\Dev bzw. ~/Dev.
#[tauri::command]
fn default_root() -> String {
    if let Ok(dev) = std::env::var("DEV") {
        if !dev.trim().is_empty() {
            return dev.trim_end_matches(['\\', '/']).to_string();
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    PathBuf::from(home).join("Dev").to_string_lossy().into_owned()
}

fn branch_from_head(head: &str) -> String {
    let head = head.trim();
    match head.strip_prefix("ref: refs/heads/") {
        Some(name) => name.to_string(),
        // Detached HEAD: roher SHA, auf 7 Zeichen kuerzen.
        None => head.chars().take(7).collect(),
    }
}

fn read_branch(repo: &Path) -> String {
    std::fs::read_to_string(repo.join(".git").join("HEAD"))
        .map(|h| branch_from_head(&h))
        .unwrap_or_default()
}

/// macOS: laeuft die App unter Rosetta (x86_64-Build auf Apple Silicon), erben Kinder die
/// Architektur — /usr/bin/git scheitert dann an den arm64-only Command Line Tools (libxcrun).
/// `arch -arm64 -x86_64` nimmt arm64 wo moeglich, auf Intel-Macs x86_64.
pub(crate) fn native(program: &str) -> (&str, Vec<&str>) {
    if cfg!(target_os = "macos") {
        ("/usr/bin/arch", vec!["-arm64", "-x86_64", program])
    } else {
        (program, Vec::new())
    }
}

/// AppImage: `AppRun` setzt LD_LIBRARY_PATH und die GTK-Variablen auf das entpackte
/// AppDir. Jeder Kindprozess erbt das und laedt dann unsere gebuendelten Bibliotheken
/// statt seiner eigenen — /usr/bin/git stirbt beim Klonen an
/// `undefined symbol: nghttp2_...` aus der mitgelieferten libnghttp2.
/// Also streichen, was ins AppDir zeigt; None heisst: Variable loeschen.
/// Setzt der AppRun-Hook hart, ohne dass ein Pfad drinsteht: GDK_BACKEND, weil die
/// Webview unter Wayland abstuerzt, GTK_THEME, weil gebuendelte Themes kaputt sind.
/// Eine per xdg-open gestartete GUI-App waere damit auf XWayland und Adwaita
/// festgenagelt. Den Originalwert hat der Hook ueberschrieben, er ist nicht mehr zu
/// holen — geloescht nimmt das Kind wenigstens die Vorgabe des Systems.
const HOOK_VARS: [&str; 3] = ["APPDIR", "GDK_BACKEND", "GTK_THEME"];

/// Gemeinsamer Anfang aller Mounts dieses AppImage. Die Runtime mountet nach
/// `$TMPDIR/.mount_<Name>XXXXXX`, die letzten sechs Zeichen sind Zufall. Startet sich
/// die App neu (Update, relaunch), erbt die neue Instanz LD_LIBRARY_PATH der alten
/// und AppRun setzt nur seine eigenen Pfade davor — die des alten Mounts muessen
/// genauso weg, sonst laedt git weiter die gebuendelte libnghttp2.
fn mount_prefix(appdir: &str) -> &str {
    let dir = appdir.trim_end_matches('/');
    let name = dir.rsplit('/').next().unwrap_or("");
    if name.starts_with(".mount_") && name.len() > ".mount_".len() + 6 {
        &dir[..dir.len() - 6]
    } else {
        dir
    }
}

fn strip_appdir(
    appdir: &str,
    vars: impl Iterator<Item = (String, String)>,
) -> Vec<(String, Option<String>)> {
    if appdir.is_empty() {
        return Vec::new();
    }
    let prefix = mount_prefix(appdir);
    let mut out: Vec<(String, Option<String>)> =
        HOOK_VARS.iter().map(|k| (k.to_string(), None)).collect();
    for (key, val) in vars {
        if HOOK_VARS.contains(&key.as_str()) || !val.contains(prefix) {
            continue;
        }
        // Pfadlisten nur kuerzen statt loeschen: was nicht im AppDir liegt, ist die
        // echte Systemumgebung und wird gebraucht (XDG_DATA_DIRS, PATH).
        // Leere Segmente fallen mit weg — AppRun haengt gern ein ":" an, und ein
        // leerer Eintrag heisst fuer den Loader "aktuelles Verzeichnis".
        let kept: Vec<&str> = val
            .split(':')
            .filter(|p| !p.is_empty() && !p.starts_with(prefix))
            .collect();
        out.push((key, (!kept.is_empty()).then(|| kept.join(":"))));
    }
    out
}

/// Nimmt dem Kommando die AppImage-Umgebung. Ausserhalb eines AppImage (deb, dev,
/// Windows, macOS) ist APPDIR nicht gesetzt und nichts aendert sich.
pub(crate) fn unbundle_env(mut set: impl FnMut(&str, Option<&str>)) {
    let Ok(appdir) = std::env::var("APPDIR") else { return };
    for (key, val) in strip_appdir(&appdir, std::env::vars()) {
        set(&key, val.as_deref());
    }
}

fn unbundle(cmd: &mut Command) {
    unbundle_env(|key, val| match val {
        Some(v) => {
            cmd.env(key, v);
        }
        None => {
            cmd.env_remove(key);
        }
    });
}

/// Startet ein Kommando ohne eigenes Konsolenfenster.
fn quiet(program: &str) -> Command {
    let (exe, pre) = native(program);
    let mut cmd = Command::new(exe);
    cmd.args(pre);
    unbundle(&mut cmd);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Prozess samt Kindern beenden. Unix: die Prozessgruppe (Kind mit process_group(0) gestartet), Windows: der Baum.
/// Die Unity-CLI startet Unity in ihrer Gruppe, Testlaeufer ihre Worker: nur das Kind zu beenden liesse sie weiterlaufen.
// ponytail: nur SIGTERM, Eskalation auf KILL erst, wenn haengende Prozesse auftreten.
pub(crate) fn kill_tree(pid: u32) {
    #[cfg(unix)]
    let _ = Command::new("kill").args(["-TERM", "--", &format!("-{pid}")]).status();
    #[cfg(windows)]
    let _ = quiet("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).status();
}

fn read_last_commit(repo: &Path) -> String {
    quiet("git")
        .arg("-C")
        .arg(repo)
        .args(["log", "-1", "--format=%cI"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

/// Laeuft auf einem Worker-Thread: ein synchrones Command wuerde den UI-Thread blockieren.
#[tauri::command]
async fn scan(root: String, extra: Vec<String>) -> Result<Vec<Repo>, String> {
    tauri::async_runtime::spawn_blocking(move || scan_blocking(root, extra))
        .await
        .map_err(|e| tr!("Scan abgebrochen: {e}", "Scan aborted: {e}"))?
}

/// root leer = kein Dev-Ordner. extra: einzeln hinzugefuegte Projektordner (auch ohne Git), fehlende fallen still weg.
fn scan_blocking(root: String, extra: Vec<String>) -> Result<Vec<Repo>, String> {
    let root = PathBuf::from(root.trim_end_matches(['\\', '/']));
    let has_root = !root.as_os_str().is_empty();
    if has_root && !root.is_dir() {
        return Err(tr!("Ordner nicht gefunden: {}", "Folder not found: {}", root.display()));
    }

    let mut dirs = Vec::new();
    let mut walker = WalkDir::new(&root).max_depth(6).into_iter().filter_entry(|_| has_root);
    while let Some(entry) = walker.next() {
        let Ok(entry) = entry else { continue };
        if !entry.file_type().is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if matches!(name.as_str(), "node_modules" | "target" | ".venv") {
            walker.skip_current_dir();
            continue;
        }
        if name != ".git" {
            continue;
        }
        // .git gefunden -> Projektordner ist der Parent, Teilbaum nicht weiter verfolgen.
        walker.skip_current_dir();
        if let Some(proj) = entry.path().parent() {
            dirs.push(proj.to_path_buf());
        }
    }
    for e in extra {
        let p = PathBuf::from(e.trim_end_matches(['\\', '/']));
        if p.is_dir() && !dirs.contains(&p) {
            dirs.push(p);
        }
    }

    // Jedes Repo kostet einen git-Prozess; nacheinander dauert das bei vielen Repos spuerbar.
    let lanes = dirs.len().div_ceil(8).max(1);
    let mut repos: Vec<Repo> = std::thread::scope(|s| {
        let workers: Vec<_> = dirs
            .chunks(lanes)
            .map(|chunk| {
                let root = &root;
                s.spawn(move || {
                    chunk
                        .iter()
                        .map(|proj| {
                            let (langs, kind) = read_langs(proj);
                            Repo {
                                path: proj.to_string_lossy().into_owned(),
                                rel: proj
                                    .strip_prefix(root)
                                    .unwrap_or(proj)
                                    .to_string_lossy()
                                    .into_owned(),
                                branch: read_branch(proj),
                                last_commit: read_last_commit(proj),
                                langs,
                                kind,
                            }
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|w| w.join().unwrap_or_default())
            .collect()
    });

    repos.sort_by_key(|a| a.rel.to_lowercase());
    Ok(repos)
}

/// Kindprozesse beenden, Deckel-Aktion zuruecksetzen; mehrfach aufrufbar.
fn shutdown(app: &tauri::AppHandle) {
    app.state::<pty::Ptys>().close_all();
    app.state::<ide::Ides>().close_all();
    app.state::<plugin_proc::Procs>().kill_all();
    awake::stop(app);
    unity::kill_all();
}

/// Current branch of each repo from .git/HEAD (file read only, cheap enough to poll).
#[tauri::command]
fn repo_branches(paths: Vec<String>) -> Vec<String> {
    paths.iter().map(|p| read_branch(Path::new(p))).collect()
}

/// Vor update.install(): unter Windows beendet der Installer die App ohne RunEvent::Exit.
#[tauri::command]
fn before_update(app: tauri::AppHandle) {
    shutdown(&app);
}

/// Windows-Build fuer xterms windowsPty (ConPTY kann erst ab 21376 selbst umbrechen); sonst None.
#[tauri::command]
fn windows_build() -> Option<u32> {
    #[cfg(windows)]
    {
        #[repr(C)]
        struct Info {
            size: u32,
            major: u32,
            minor: u32,
            build: u32,
            platform: u32,
            sp: [u16; 128],
        }
        #[link(name = "ntdll")]
        extern "system" {
            fn RtlGetVersion(i: *mut Info) -> i32;
        }
        // RtlGetVersion statt GetVersionEx: ohne Manifest-Eintrag luegt GetVersionEx (meldet 9200).
        let mut i = Info { size: std::mem::size_of::<Info>() as u32, major: 0, minor: 0, build: 0, platform: 0, sp: [0; 128] };
        (unsafe { RtlGetVersion(&mut i) } == 0).then_some(i.build)
    }
    #[cfg(not(windows))]
    None
}

/// Oeffnet einen Ordner im Datei-Explorer; eine Datei zeigt er markiert in ihrem Ordner.
#[tauri::command]
fn reveal(path: String) -> Result<(), String> {
    // explorer /select versteht kein "/" (oeffnet sonst "Dokumente"); Terminal-Pfade kommen gemischt.
    let p = PathBuf::from(if cfg!(windows) { path.replace('/', "\\") } else { path.clone() });
    let shown = if p.is_file() {
        select_file(&p)
    } else if p.is_dir() {
        open_system(&p)
    } else {
        return Err(tr!("Nicht gefunden: {path}", "Not found: {path}"));
    };
    shown.map_err(|e| tr!("Explorer konnte nicht geoeffnet werden: {e}", "Explorer could not be opened: {e}"))
}

fn select_file(p: &Path) -> std::io::Result<()> {
    let mut cmd;
    if cfg!(target_os = "macos") {
        cmd = Command::new("open");
        cmd.arg("-R").arg(p);
    } else if cfg!(windows) {
        cmd = Command::new("explorer");
        // explorer will "/select,<pfad>" als ein Argument, Rusts Quoting um das Ganze versteht es nicht.
        #[cfg(windows)]
        std::os::windows::process::CommandExt::raw_arg(&mut cmd, format!("/select,\"{}\"", p.display()));
    } else {
        return open_system(p.parent().unwrap_or(p));
    }
    detach(cmd)
}

/// Pfade aus dem Terminal (absolut, ~/ erlaubt): je Pfad der aufgeloeste Pfad und ob Ordner; None = gibt es nicht.
#[tauri::command]
fn path_kinds(paths: Vec<String>) -> Vec<Option<(String, bool)>> {
    paths
        .into_iter()
        .map(|p| {
            let full = match p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
                Some(rest) => skills::home().join(rest),
                None => PathBuf::from(&p),
            };
            // Claudes Ausgabe ist fremder Text: Netzpfade nie anfassen (schon das Pruefen verbindet per SMB).
            if !files::local_disk(&full.to_string_lossy()) {
                return None;
            }
            let meta = std::fs::metadata(&full).ok()?;
            Some((full.to_string_lossy().into_owned(), meta.is_dir()))
        })
        .collect()
}

/// Nur Git-Repos echt unterhalb des Dev-Ordners, nie den Dev-Ordner selbst.
fn trashable(path: &str, root: &str) -> Result<PathBuf, String> {
    let dir = Path::new(path).canonicalize().map_err(|e| tr!("Ordner nicht gefunden: {e}", "Folder not found: {e}"))?;
    let root = Path::new(root).canonicalize().map_err(|e| tr!("Dev-Ordner nicht gefunden: {e}", "Dev folder not found: {e}"))?;
    if dir == root || !dir.starts_with(&root) {
        return Err(tr!("Liegt nicht im Dev-Ordner: {path}", "Not inside the dev folder: {path}"));
    }
    if !dir.join(".git").exists() {
        return Err(tr!("Kein Git-Repo: {path}", "Not a Git repo: {path}"));
    }
    Ok(dir)
}

/// Vorab pruefen, ob trash_repo loeschen wuerde: vorher werden Sitzung und Run beendet.
#[tauri::command]
fn trash_check(path: String, root: String) -> Result<(), String> {
    trashable(&path, &root).map(|_| ())
}

/// Verschiebt das Repo in den Papierkorb, damit ein Fehlklick wiederherstellbar bleibt.
#[tauri::command]
async fn trash_repo(app: tauri::AppHandle, path: String, root: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = trashable(&path, &root)?;
        // Erst sperren, dann beenden: eine Erweiterung, die ihren Prozess sofort neu startet, hielte den Ordner wieder fest.
        let roots = app.state::<preview::PreviewRoots>();
        let open = roots.remove(&dir);
        app.state::<plugin_proc::Procs>().end_project(&dir);
        let deleted = trash::delete(&dir).map_err(|e| tr!("Löschen fehlgeschlagen: {e}", "Delete failed: {e}"));
        if deleted.is_err() && open {
            roots.insert(dir);
        }
        deleted
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Oeffnet Ordner oder URL mit dem Standardprogramm (Explorer, Finder, xdg-open).
/// Navigation der Webview (auch iframes) pruefen. Links, die JS nicht abfaengt (natives Kontextmenue
/// "Link oeffnen" u. ae.), landeten sonst in der App: extern -> System-Browser, App-Unterseiten -> 404.
/// localhost bleibt erlaubt, die Vorschau zeigt lokale Dev-Server.
// ponytail: externe Seiten in der Vorschau oeffnen damit im Browser; Frame-Unterscheidung erst wenn noetig
/// Some(true) = erlauben, Some(false) = verwerfen, None = im System-Browser oeffnen.
fn nav(url: &tauri::Url, dev: Option<&tauri::Url>) -> Option<bool> {
    // Nur das Fragefenster selbst laedt ask://.
    if ask::own(url) {
        return Some(false);
    }
    if url.scheme() == "ipc" || url.host_str() == Some("ipc.localhost") {
        return Some(true);
    }
    if url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost") || dev.is_some_and(|d| d.origin() == url.origin()) {
        // Start-URL: tauri://localhost (leerer Pfad, macOS) bzw. .../index.html je nach Plattform
        return Some(matches!(url.path(), "" | "/" | "/index.html"));
    }
    match url.scheme() {
        "http" | "https" if matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) => Some(true),
        "http" | "https" => None,
        "about" | "data" | "blob" => Some(true),
        _ => Some(false),
    }
}

pub(crate) fn open_system(target: impl AsRef<std::ffi::OsStr>) -> std::io::Result<()> {
    let prog = if cfg!(windows) {
        "explorer"
    } else if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    let mut cmd = Command::new(prog);
    cmd.arg(target);
    detach(cmd)
}

/// http(s)-Link im Standardbrowser. Windows: explorer zerlegt URLs an Kommas, url.dll nimmt die Zeile unveraendert.
pub(crate) fn open_link(url: &str) -> std::io::Result<()> {
    if cfg!(windows) {
        let mut cmd = Command::new("rundll32");
        cmd.args(["url.dll,FileProtocolHandler", url]);
        detach(cmd)
    } else {
        open_system(url)
    }
}

fn detach(mut cmd: Command) -> std::io::Result<()> {
    unbundle(&mut cmd);
    // wait im Thread, sonst bleibt unter Unix ein Zombie-Prozess stehen
    let mut child = cmd.spawn()?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Holt das Fenster aus dem Tray zurueck. Versteckt reicht nicht als Annahme:
/// es kann genauso gut nur minimiert sein.
fn reopen(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    ask::raise(app);
}

/// Standardmenue, aber "Beenden" (Cmd+Q) laeuft ueber quit::quit und fragt bei ungespeicherten Aenderungen.
/// Das vordefinierte Beenden ruft terminate: und kaeme ohne Rueckfrage daran vorbei.
// ponytail: Dock > Beenden und Abmelden rufen ebenfalls terminate:. Abfangen hiesse applicationShouldTerminate
// im App-Delegate, das tao nicht anbietet.
#[cfg(target_os = "macos")]
fn menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let menu = tauri::menu::Menu::default(app)?;
    // Erstes Untermenue = App-Menue, sein letzter Eintrag = Beenden.
    if let Some(sub) = menu.items()?.first().and_then(|i| i.as_submenu()) {
        sub.remove_at(sub.items()?.len().saturating_sub(1))?;
        sub.append(&tauri::menu::MenuItem::with_id(app, "quit", tr!("L'Atelier de Claude beenden", "Quit L'Atelier de Claude"), true, Some("Cmd+Q"))?)?;
    }
    Ok(menu)
}

/// Schliessen versteckt ins Tray statt zu beenden. Das Frontend setzt es aus den Einstellungen.
static TRAY: AtomicBool = AtomicBool::new(true);
/// Tray-Icon liess sich anlegen. Sonst versteckte Schliessen das Fenster unerreichbar (z. B. Linux ohne AppIndicator).
static TRAY_OK: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn set_tray(on: bool) {
    TRAY.store(on && TRAY_OK.load(Ordering::Relaxed), Ordering::Relaxed);
}

/// Versteckt das Fenster. macOS: ein verstecktes Vollbildfenster hinterliesse einen schwarzen Space,
/// darum erst Vollbild verlassen.
fn hide(window: &tauri::Window) {
    if !window.is_fullscreen().unwrap_or(false) {
        let _ = window.hide();
        return;
    }
    let _ = window.set_fullscreen(false);
    let w = window.clone();
    // shortcut: feste Wartezeit fuer die Vollbild-Animation, tao meldet ihr Ende nicht eigens; bei Rucklern auf windowDidExitFullScreen umstellen.
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(800));
        let _ = w.hide();
    });
}

/// settings.json fuer die Seite, nur diese Datei: die Rechte des Store-Plugins luden jede JSON-Datei, auch die Freigaben.
/// Derselbe Speicher wie in forge.rs; Autosave und Speichern beim Beenden macht das Plugin.
fn settings(app: &tauri::AppHandle) -> Result<std::sync::Arc<tauri_plugin_store::Store<tauri::Wry>>, String> {
    use tauri_plugin_store::StoreExt;
    app.store("settings.json").map_err(|e| e.to_string())
}

#[tauri::command]
fn settings_get(app: tauri::AppHandle, key: String) -> Result<Option<serde_json::Value>, String> {
    Ok(settings(&app)?.get(key))
}

#[tauri::command]
fn settings_set(app: tauri::AppHandle, key: String, value: serde_json::Value) -> Result<(), String> {
    settings(&app)?.set(key, value);
    Ok(())
}

/// Eigener Schliessen-Knopf und Esc bei Tray an: nur verstecken. Natives Schliessen (Alt+F4) beendet, siehe on_window_event.
#[tauri::command]
fn hide_window(window: tauri::Window) {
    // Eine offene Sicherheitsfrage darf nicht allein auf dem Schirm bleiben.
    if !ask::is_open() {
        hide(&window);
    }
}

/// Tray-Icon mit Menue. Mit Tray an der einzige Weg, die App wirklich zu beenden.
/// Linux: tray-icon laedt libappindicator erst beim Bauen und bricht ohne sie per panic ab (Release: abort),
/// das map_err in setup() kaeme nie dran. Und ohne StatusNotifierWatcher (GNOME ohne AppIndicator-Erweiterung)
/// waere das Icon unsichtbar, Schliessen versteckte das Fenster dann ins Nichts.
#[cfg(target_os = "linux")]
fn tray_supported() -> bool {
    use gio::prelude::*;
    let libs = ["libayatana-appindicator3.so.1", "libappindicator3.so.1", "libayatana-appindicator3.so", "libappindicator3.so"];
    if !libs.iter().any(|l| unsafe { libloading::Library::new(l) }.is_ok()) {
        eprintln!("Tray nicht verfügbar: keine AppIndicator-Bibliothek");
        return false;
    }
    let watcher = gio::bus_get_sync(gio::BusType::Session, None::<&gio::Cancellable>).ok().and_then(|bus| {
        bus.call_sync(
            Some("org.freedesktop.DBus"),
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "NameHasOwner",
            Some(&("org.kde.StatusNotifierWatcher",).to_variant()),
            gio::glib::VariantTy::new("(b)").ok(),
            gio::DBusCallFlags::NONE,
            2000,
            None::<&gio::Cancellable>,
        )
        .ok()?
        .get::<(bool,)>()
    });
    if watcher != Some((true,)) {
        eprintln!("Tray nicht verfügbar: kein StatusNotifierWatcher auf dem Session-Bus");
    }
    watcher == Some((true,))
}

#[cfg(not(target_os = "linux"))]
fn tray_supported() -> bool {
    true
}

fn tray_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let oeffnen = MenuItem::with_id(app, "oeffnen", tr!("Öffnen", "Open"), true, None::<&str>)?;
    let beenden = MenuItem::with_id(app, "beenden", tr!("Beenden", "Quit"), true, None::<&str>)?;
    Menu::with_items(app, &[&oeffnen, &beenden])
}

/// Menus are built at startup, before the frontend reports the language: rebuild them with the current one.
pub(crate) fn relabel_menus(app: &tauri::AppHandle) {
    if let Some(t) = app.tray_by_id("main") {
        let _ = tray_menu(app).and_then(|m| t.set_menu(Some(m)));
    }
    #[cfg(target_os = "macos")]
    let _ = menu(app).and_then(|m| app.set_menu(m));
}

fn tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let menu = tray_menu(app)?;

    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("L'Atelier de Claude")
        .menu(&menu)
        // Linksklick oeffnet, das Menue haengt auf rechts. Linux (AppIndicator) kennt keine Klick-Events:
        // dort oeffnet jeder Klick das Menue, "Öffnen" steht deshalb oben.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "oeffnen" => reopen(app),
            "beenden" => quit::quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                reopen(tray.app_handle());
            }
        });
    // macOS: einfarbiges Template, das System faerbt es passend zur Menueleiste.
    if cfg!(target_os = "macos") {
        builder = builder
            .icon(tauri::include_image!("icons/tray-template.png"))
            .icon_as_template(true);
    } else if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// Aus Finder/Dock gestartet ist PATH nur /usr/bin:/bin:… — git findet dann weder git-lfs
/// noch Credential-Helper aus Homebrew & Co. PATH daher einmal aus der Login-Shell holen.
fn login_path() -> Option<String> {
    // Leeres/fehlendes SHELL: Plattform-Standard wie im Terminal (Linux hat meist kein /bin/zsh).
    let sh = std::env::var("SHELL").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| crate::pty::UNIX_SHELL.into());
    let out = quiet(&sh)
        .args(["-lic", "printf '\\n__PATH__%s__PATH__' \"$PATH\""])
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    let s = String::from_utf8_lossy(&out.stdout);
    let path = s.split("__PATH__").nth(1)?;
    (!path.is_empty()).then(|| path.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    safemode::init();
    // Vor allen Threads, set_var ist nicht threadsicher.
    if cfg!(unix) {
        if let Some(path) = login_path() {
            std::env::set_var("PATH", path);
        }
    }
    // WebKitGTK mit DMABUF-Renderer zeigt auf NVIDIA nur ein weisses Fenster (v2.tauri.app/develop/debug/linux-graphics).
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() && Path::new("/proc/driver/nvidia/version").exists() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    // Before any webview exists: WKWebView reads this at first use, default NO.
    #[cfg(target_os = "macos")]
    {
        use objc2_foundation::{ns_string, NSUserDefaults};
        let d = NSUserDefaults::standardUserDefaults();
        let k = ns_string!("WebContinuousSpellCheckingEnabled");
        // Only seed it so a later user toggle wins. Not WebAutomaticSpellingCorrectionEnabled: it would rewrite words like "refactor".
        if d.objectForKey(k).is_none() {
            d.setBool_forKey(true, k);
        }
    }
    let builder = tauri::Builder::default();
    // Dev builds started by scripts/dev-bg.mjs: launch behind the app in front instead of taking focus.
    #[cfg(all(target_os = "macos", debug_assertions))]
    let builder = builder.activate_ignoring_other_apps(std::env::var_os("OCUI_BACKGROUND").is_none());
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu).on_menu_event(|app, event| {
        if event.id().as_ref() == "quit" {
            quit::quit(app);
        }
    });
    // Muss als erstes Plugin rein. Zweiter Start (z.B. neben Autostart) holt nur das Fenster vor.
    // Nicht im Dev-Build, sonst uebergibt `tauri dev` an die installierte App und beendet sich.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| reopen(app)));
    builder
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .manage(pty::Ptys::default())
        .manage(complete::Completer::default())
        .manage(preview::PreviewRoots::default())
        .manage(ide::Ides::<tauri::Wry>::default())
        .manage(plugins::PluginDiags::default())
        .manage(plugin_proc::Procs::default())
        // WebView neu geladen: die Plugins der alten Seite sind weg, ihre Programme haetten keinen Besitzer mehr.
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Started {
                webview.state::<plugin_proc::Procs>().reset();
                plugin_mcp::reset();
                ide::drop_asks();
            }
        })
        .register_asynchronous_uri_scheme_protocol("plugin", |ctx, req, responder| {
            plugins::serve(ctx.app_handle(), req, responder)
        })
        .register_asynchronous_uri_scheme_protocol("preview", |ctx, req, responder| {
            preview::serve(ctx.app_handle(), req, responder)
        })
        .register_asynchronous_uri_scheme_protocol("ask", |ctx, req, responder| {
            ask::serve(ctx.webview_label(), req, responder)
        })
        .invoke_handler(tauri::generate_handler![
            default_root,
            scan,
            repo_branches,
            reveal,
            before_update,
            windows_build,
            path_kinds,
            trash_repo,
            trash_check,
            set_tray,
            hide_window,
            settings_get,
            settings_set,
            ask::pick_path,
            ask::window_op,
            ask::window_theme,
            ask::window_badge,
            ask::window_zoom,
            theme_css::theme_css_check,
            theme_css::theme_css_import,
            deps::deps_missing,
            deps::deps_install,
            pty::pty_open,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_close,
            pty::claude_login,
            pty::claude_btw,
            share::share_start,
            share::share_stop,
            share::share_write,
            share::share_snapshot,
            share::share_join,
            share::share_call,
            share::share_image,
            complete::ai_complete,
            accounts::claude_accounts,
            accounts::claude_account_add,
            accounts::claude_account_added,
            accounts::claude_account_use,
            accounts::claude_account_remove,
            accounts::claude_account_share,
            accounts::claude_account_legacy_forget,
            forge::forge_login,
            forge::forge_logout,
            forge::forge_has_token,
            forge::forge_import_cli,
            forge::forge_repos,
            forge::forge_pulls,
            forge::forge_releases,
            forge::forge_download,
            forge::forge_release_save,
            forge::forge_release_delete,
            forge::forge_runs,
            forge::forge_jobs,
            forge::forge_run_action,
            forge::forge_clone,
            forge::forge_create_remote,
            create::repo_langs,
            create::repo_create,
            forge::forge_repo_account,
            forge::forge_set_repo_account,
            forge::open_url,
            forge::forge_web_url,
            git::git_status,
            git::git_log,
            git::git_show,
            git::git_diff,
            git::git_stage,
            git::git_unstage,
            git::git_discard,
            git::git_discard_staged,
            git::git_apply,
            git::git_commit,
            git::git_branches,
            git::git_checkout,
            git::git_branch_delete,
            git::git_branch_rename,
            git::git_merge,
            git::git_rebase,
            git::git_rewrite,
            git::git_squash,
            git::git_reword,
            git::git_custom,
            git::git_pushed,
            git::git_abort,
            git::git_continue,
            git::git_cherry_pick,
            git::git_revert,
            git::git_reset,
            git::git_fetch,
            git::git_pull,
            git::git_push,
            git::git_remotes,
            git::git_stashes,
            git::git_submodules,
            git::git_submodule_update,
            git::git_stash_push,
            git::git_stash_apply,
            git::git_stash_drop,
            git::git_stash_show,
            git::git_tags,
            git::git_tag_create,
            git::git_tag_delete,
            git::git_tag_push,
            git::git_get_base,
            git::git_nesting,
            git::git_set_base,
            git::git_ext_get,
            git::git_ext_set,
            extensions::ext_dir,
            extensions::ext_scan,
            plugins::app_plugins_list,
            plugins::app_plugin_install,
            plugins::app_plugin_remove,
            plugins::app_plugin_info,
            plugins::app_plugin_grants_reset,
            plugins::app_plugin_log_open,
            plugin_dev::app_plugin_check,
            plugin_dev::app_plugin_dev,
            plugin_dev::app_plugin_dev_list,
            plugin_dev::app_plugin_dev_apply,
            plugin_dev::app_plugin_dev_stop,
            safemode::app_restart,
            plugin_git::app_plugin_install_git,
            plugin_git::app_plugin_update_git,
            plugin_git::app_plugin_pins,
            plugin_git::app_plugin_updates,
            plugin_git::app_plugin_recs,
            vsix::app_vsix_inspect,
            vsix::app_vsix_install,
            git::git_conflict,
            git::git_resolve,
            git::git_resolve_side,
            git::git_conflict_sides,
            unity::unity_info,
            unity::unity_setup,
            unity::unity_open,
            unity::unity_close,
            unity::unity_test,
            files::fs_image,
            files::git_image,
            files::fs_list,
            files::fs_read,
            files::fs_write,
            files::fs_stat,
            files::fs_info,
            plugins::plugin_diagnostics,
            plugins::plugin_diagnostics_clear,
            plugin_proc::plugin_spawn,
            plugin_proc::plugin_spawn_server,
            plugin_proc::plugin_proc_page,
            plugin_proc::plugin_proc_send,
            plugin_proc::plugin_proc_end,
            plugin_proc::plugin_proc_kill,
            plugin_proc::plugin_which,
            plugin_proc::plugin_access,
            plugin_mcp::plugin_mcp_on,
            files::fs_create,
            files::fs_rename,
            files::fs_delete,
            files::fs_files,
            files::fs_diff,
            files::fs_gutter,
            files::fs_search,
            preview::preview_allow,
            quit::editor_dirty,
            quit::quit_now,
            skills::skills_list,
            skills::skills_write_local,
            skills::claude_settings_read,
            skills::claude_settings_write,
            keys::keys_read,
            keys::keys_write,
            skills::claude_global_read,
            skills::claude_global_write,
            skills::mods_list,
            skills::plugins_list,
            skills::plugins_run,
            activity::claude_activity,
            activity::claude_panel,
            activity::claude_command,
            activity::claude_image,
            activity::claude_thumb,
            activity::claude_agent_log,
            history::claude_sessions,
            workflows::workflows_list,
            workflows::workflows_save,
            workflows::workflows_delete,
            ide::ide_notify,
            ide::ide_reply,
            ide::ide_answer,
            devbridge::dev_bridge_reply,
            ide::ide_editor_state,
            l10n::set_lang,
            awake::set_awake
        ])
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("nav-guard")
                // Plugins starten vor den Fenstern: die Seite kann die Erweiterungen noch nicht abfragen.
                .setup(|app, _| {
                    plugins::adopt_bundled(app);
                    Ok(())
                })
                // Laeuft vor den Skripten der Seite (app.html): abgesicherter Modus schon beim ersten Bild.
                .js_init_script(format!("window.__ATELIER_SAFE__ = {};", safemode::on()))
                .on_navigation(|w, url| {
                    if w.label() != "main" {
                        return ask::own(url);
                    }
                    nav(url, w.app_handle().config().build.dev_url.as_ref()).unwrap_or_else(|| {
                        let _ = open_link(url.as_str());
                        false
                    })
                })
                .build(),
        )
        .setup(|app| {
            if let Ok(d) = app.path().app_data_dir() {
                files::lock_app_data(&d);
            }
            awake::start(app.handle());
            #[cfg(debug_assertions)]
            devbridge::start(app.handle());
            // Plugin was renamed open-claude -> atelier: fix the stored theme key, drop the stale release copy.
            // Release only: dev builds share both with an installed older release that still uses the old name.
            #[cfg(not(debug_assertions))]
            {
                skills::migrate_theme(&activity::config_dir());
                if let Ok(d) = app.path().app_data_dir() {
                    let _ = std::fs::remove_dir_all(d.join("mods/open-claude"));
                }
            }
            deps::auto_update();
            // Kontenliste fuer git fetch/pull/push mit automatisch gewaehltem Konto (forge::repo_auth).
            forge::known(app.handle());
            // WebKitGTK spellchecks per context, off by default; the context is shared, so one call covers all windows.
            // Config windows already exist here (tauri's setup builds them before calling this hook).
            #[cfg(target_os = "linux")]
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.with_webview(|wv| {
                    use webkit2gtk::{WebContextExt, WebViewExt};
                    if let Some(ctx) = wv.inner().context() {
                        ctx.set_spell_checking_enabled(true);
                    }
                });
            }
            // Windows: WebView2's own script dialogs off (dev too): alert/confirm/prompt, reachable through an about:blank iframe,
            // would open over the security question. Release also turns the browser keys off (Ctrl+R/Ctrl+Shift+R/F5 reload,
            // Ctrl+P print, Ctrl+F find, F12 DevTools, Back/Forward): a desktop app, not a browser. The page still gets the
            // keydown, so the app's own shortcuts work. Dev builds keep them for reload and DevTools.
            #[cfg(windows)]
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.with_webview(|wv| unsafe {
                    let settings = wv.controller().CoreWebView2().and_then(|c| c.Settings());
                    if let Err(e) = settings.as_ref().map_err(Clone::clone).and_then(|s| s.SetAreDefaultScriptDialogsEnabled(false)) {
                        eprintln!("WebView2 script dialogs: {e}");
                    }
                    #[cfg(not(debug_assertions))]
                    {
                        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
                        use windows::core::Interface;
                        if let Err(e) = settings.and_then(|s| s.cast::<ICoreWebView2Settings3>()).and_then(|s| s.SetAreBrowserAcceleratorKeysEnabled(false)) {
                            eprintln!("WebView2 browser keys: {e}");
                        }
                    }
                });
            }
            // Ohne Tray (Linux ohne AppIndicator-Bibliothek) weiterstarten, Schliessen beendet dann.
            let ok = tray_supported() && tray(app.handle()).map_err(|e| eprintln!("Tray nicht verfügbar: {e}")).is_ok();
            TRAY_OK.store(ok, Ordering::Relaxed);
            TRAY.store(ok, Ordering::Relaxed);
            Ok(())
        })
        // Natives Schliessen: Windows/Linux Alt+F4 oder Taskleiste beenden die App (bei laufenden Sitzungen und
        // ungespeicherten Aenderungen erst fragen); ins Tray legen dort nur der eigene Knopf und Esc (hide_window).
        // macOS: roter Knopf versteckt bei Tray an, wie dort ueblich; Beenden ueber Cmd+Q oder das Tray-Menue.
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return ask::window_event(window, event);
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if cfg!(target_os = "macos") && TRAY.load(Ordering::Relaxed) {
                    hide(window);
                } else {
                    quit::quit(window.app_handle());
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| match event {
            tauri::RunEvent::Exit => shutdown(app),
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => reopen(app),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn navigation_nur_app_und_lokal() {
        let u = |s: &str| tauri::Url::parse(s).unwrap();
        let dev = u("http://localhost:1420");
        let nav = |s: &str| super::nav(&u(s), Some(&dev));
        assert_eq!(nav("http://localhost:1420/"), Some(true));
        assert_eq!(nav("http://localhost:1420/releases"), Some(false));
        assert_eq!(nav("tauri://localhost/"), Some(true));
        assert_eq!(nav("tauri://localhost/releases"), Some(false));
        // Release auf macOS laedt tauri://localhost (leerer Pfad) bzw. /index.html
        assert_eq!(nav("tauri://localhost"), Some(true));
        assert_eq!(nav("tauri://localhost/index.html"), Some(true));
        assert_eq!(nav("http://tauri.localhost/index.html"), Some(true));
        assert_eq!(nav("http://tauri.localhost/x"), Some(false));
        assert_eq!(nav("http://ipc.localhost/plugin%3Afoo"), Some(true));
        assert_eq!(nav("http://localhost:5173/app"), Some(true));
        assert_eq!(nav("about:blank"), Some(true));
        assert_eq!(nav("https://github.com/x"), None);
        assert_eq!(nav("file:///etc/passwd"), Some(false));
        assert_eq!(nav("javascript:alert(1)"), Some(false));
    }

    use super::{branch_from_head, kind_in, kind_or_lang, langs_in, scan_blocking, strip_appdir, trashable, HOOK_VARS};

    const APPDIR: &str = "/tmp/.mount_OpenCl42";

    fn stripped(vars: &[(&str, &str)]) -> Vec<(String, Option<String>)> {
        let owned = vars.iter().map(|(k, v)| (k.to_string(), v.to_string()));
        strip_appdir(APPDIR, owned)
    }

    /// None: bleibt unangetastet. Some(None): wird geloescht.
    /// Some(Some(v)): wird auf v gekuerzt.
    fn wert(vars: &[(&str, &str)], key: &str) -> Option<Option<String>> {
        stripped(vars).into_iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    #[test]
    fn loescht_variablen_die_nur_ins_appdir_zeigen() {
        // Der Fall aus dem Bug: git laedt sonst unsere libnghttp2 statt der vom System.
        let env = &[
            ("LD_LIBRARY_PATH", "/tmp/.mount_OpenCl42/usr/lib:/tmp/.mount_OpenCl42/lib"),
            ("GDK_PIXBUF_MODULE_FILE", "/tmp/.mount_OpenCl42/usr/lib/loaders.cache"),
        ];
        assert_eq!(wert(env, "APPDIR"), Some(None));
        assert_eq!(wert(env, "LD_LIBRARY_PATH"), Some(None));
        assert_eq!(wert(env, "GDK_PIXBUF_MODULE_FILE"), Some(None));
        // AppRun haengt ein abschliessendes ":" an; das leere Segment darf nicht
        // als Wert uebrigbleiben, sonst sucht der Loader im Arbeitsverzeichnis.
        let trailing = &[("LD_LIBRARY_PATH", "/tmp/.mount_OpenCl42/usr/lib/:")];
        assert_eq!(wert(trailing, "LD_LIBRARY_PATH"), Some(None));
    }

    #[test]
    fn streicht_auch_pfade_eines_frueheren_mounts() {
        // Nach relaunch: AppRun der neuen Instanz setzt sich vor die Pfade der alten.
        let env = &[(
            "LD_LIBRARY_PATH",
            "/tmp/.mount_OpenCl42/usr/lib/:/tmp/.mount_OpenClxyzw/usr/lib/:/opt/lib:",
        )];
        assert_eq!(wert(env, "LD_LIBRARY_PATH"), Some(Some("/opt/lib".into())));
        // Ein anderes AppImage bleibt unangetastet.
        let fremd = &[("LD_LIBRARY_PATH", "/tmp/.mount_Krita0abcdef/usr/lib")];
        assert_eq!(wert(fremd, "LD_LIBRARY_PATH"), None);
    }

    #[test]
    fn kuerzt_pfadlisten_statt_sie_zu_leeren() {
        // XDG_DATA_DIRS haengt das AppDir vorne an; der Systemteil muss bleiben.
        let env = &[("XDG_DATA_DIRS", "/tmp/.mount_OpenCl42/usr/share:/usr/share:/usr/local/share")];
        assert_eq!(wert(env, "XDG_DATA_DIRS"), Some(Some("/usr/share:/usr/local/share".into())));
        // PATH beginnt mit $APPDIR/usr/bin — sonst findet ein Kind dort ocui-sh.
        let path = &[("PATH", "/tmp/.mount_OpenCl42/usr/bin:/usr/bin:/bin")];
        assert_eq!(wert(path, "PATH"), Some(Some("/usr/bin:/bin".into())));
    }

    #[test]
    fn raeumt_auch_die_hart_gesetzten_hook_variablen_weg() {
        let env = &[("GDK_BACKEND", "x11"), ("GTK_THEME", "Adwaita:dark")];
        assert_eq!(wert(env, "GDK_BACKEND"), Some(None));
        assert_eq!(wert(env, "GTK_THEME"), Some(None));
        // Kein Doppeleintrag, obwohl sie schon in HOOK_VARS stehen.
        assert_eq!(stripped(env).len(), HOOK_VARS.len());
    }

    #[test]
    fn laesst_umgebung_ohne_appdir_in_ruhe() {
        assert_eq!(wert(&[("HOME", "/home/m"), ("PATH", "/usr/bin:/bin")], "PATH"), None);
        // Ausserhalb eines AppImage faellt die Bereinigung ganz weg.
        assert!(strip_appdir("", std::iter::empty()).is_empty());
    }

    #[test]
    fn findet_tief_verschachtelte_repos() {
        let root = std::env::temp_dir().join(format!("ocui-scan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for p in ["a/b/c/d/tief/.git", "flach/.git", "node_modules/x/.git"] {
            std::fs::create_dir_all(root.join(p)).unwrap();
        }
        let repos = scan_blocking(root.display().to_string(), vec![]).unwrap();
        let mut rels: Vec<String> = repos.iter().map(|r| r.rel.replace('\\', "/")).collect();
        rels.sort();
        assert_eq!(rels, ["a/b/c/d/tief", "flach"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn einzelprojekte_ohne_dev_ordner() {
        let root = std::env::temp_dir().join(format!("ocui-extra-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("ohne-git")).unwrap();
        std::fs::create_dir_all(root.join("dev/repo/.git")).unwrap();
        let p = |s: &str| root.join(s).display().to_string();
        // Ohne Dev-Ordner nur die Einzelprojekte; fehlende fallen weg, doppelte zaehlen einmal.
        let paths = |r: Vec<crate::Repo>| {
            let mut v: Vec<_> = r.into_iter().map(|r| r.path).collect();
            v.sort();
            v
        };
        assert_eq!(paths(scan_blocking(String::new(), vec![p("ohne-git"), p("weg")]).unwrap()), [p("ohne-git")]);
        assert_eq!(paths(scan_blocking(p("dev"), vec![p("dev/repo"), p("ohne-git")]).unwrap()), [p("dev/repo"), p("ohne-git")].map(|s| s.replace('/', std::path::MAIN_SEPARATOR_STR)));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn loescht_nur_repos_im_dev_ordner() {
        let root = std::env::temp_dir().join(format!("ocui-trash-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("repo/.git")).unwrap();
        std::fs::create_dir_all(root.join("kein-repo")).unwrap();
        let r = root.display().to_string();
        let p = |s: &str| root.join(s).display().to_string();
        assert!(trashable(&p("repo"), &r).is_ok());
        assert!(trashable(&p("kein-repo"), &r).is_err());
        assert!(trashable(&r, &r).is_err());
        // Ausbruch per ".." aus dem Dev-Ordner.
        assert!(trashable(&p("repo/../.."), &p("repo")).is_err());
        assert!(trashable(&p("fehlt"), &r).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn erkennt_sprachen_an_projektdateien() {
        assert_eq!(langs_in(&names(&["Cargo.toml", "src"])), ["Rust"]);
        assert_eq!(langs_in(&names(&["adesk.csproj"])), ["C#"]);
        // Neues Solution-Format, csproj nur in Unterordnern.
        assert_eq!(langs_in(&names(&["MEFactory.slnx", "MEFactory"])), ["C#"]);
        // tsconfig.json schlaegt package.json, sonst stuende beides da.
        assert_eq!(langs_in(&names(&["package.json", "tsconfig.json"])), ["TypeScript"]);
        assert_eq!(langs_in(&names(&["package.json"])), ["JavaScript"]);
        assert!(langs_in(&names(&["README.md"])).is_empty());
    }

    #[test]
    fn erkennt_projekttyp() {
        let k = |list: &[&str], unity| kind_in(&names(list), unity);
        assert_eq!(k(&["Assets", "Game.sln", "Game.csproj"], true).as_deref(), Some("Unity"));
        // Unity schlaegt alles andere, auch wenn zufaellig ein Marker daneben liegt.
        assert_eq!(k(&["Assets", "package.json", "src-tauri"], true).as_deref(), Some("Unity"));
        assert_eq!(k(&["src-tauri", "svelte.config.js", "package.json"], false).as_deref(), Some("Tauri"));
        assert_eq!(k(&["project.godot", "Game.csproj"], false).as_deref(), Some("Godot"));
        assert_eq!(k(&["Shooter.UPROJECT", "Source"], false).as_deref(), Some("Unreal"));
        assert_eq!(k(&["pubspec.yaml"], false).as_deref(), Some("Flutter"));
        assert_eq!(k(&["next.config.mjs", "package.json"], false).as_deref(), Some("Next.js"));
        assert_eq!(k(&["svelte.config.js"], false).as_deref(), Some("SvelteKit"));
        assert_eq!(k(&["manage.py", "requirements.txt"], false).as_deref(), Some("Django"));
        // Nur Sprache, kein Typ; Ordner namens "Assets" allein ist kein Unity.
        assert_eq!(k(&["Cargo.toml", "src"], false), None);
        assert_eq!(k(&["Assets"], false), None);
    }

    #[test]
    fn ohne_typ_zaehlt_die_sprache() {
        let k = |list: &[&str]| {
            let n = names(list);
            kind_or_lang(&n, &langs_in(&n), false)
        };
        assert_eq!(k(&["Game.csproj", "Game.sln"]).as_deref(), Some("C#"));
        assert_eq!(k(&["Cargo.toml", "src"]).as_deref(), Some("Rust"));
        // Ein erkannter Typ geht vor.
        assert_eq!(k(&["src-tauri", "package.json"]).as_deref(), Some("Tauri"));
        assert_eq!(k(&["README.md"]), None);
    }

    #[test]
    fn parses_head() {
        assert_eq!(branch_from_head("ref: refs/heads/feature/x\n"), "feature/x");
        assert_eq!(branch_from_head("ref: refs/heads/main\n"), "main");
        assert_eq!(
            branch_from_head("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0\n"),
            "a1b2c3d"
        );
    }
}
