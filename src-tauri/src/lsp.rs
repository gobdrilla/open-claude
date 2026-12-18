//! Language-Server fuer den Editor: je (Projekt, Server) ein Prozess ueber stdio. Rust haelt nur Prozess,
//! Content-Length-Framing und die zuletzt gemeldeten Diagnostics (fuer getDiagnostics im IDE-Protokoll);
//! den Client macht @codemirror/lsp-client im Frontend (src/lib/lsp.svelte.ts).
//! Server fuehren Projektcode aus (build.rs, Proc-Macros, Plugins): das Frontend startet sie nur nach Freigabe,
//! und es nennt nur einen Schluessel aus SERVERS, nie einen Befehl.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{mpsc, Arc, Mutex};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime};

/// (Schluessel, Programm, Argumente, liegt auch in node_modules/.bin, Installationshinweis).
/// Schluessel muessen zu SERVERS in src/lib/lsp.logic.ts passen.
/// npm-Server teilen sich ein Prefix: svelte-language-server will typescript als Peer in ^5.9/^6, ein freies
/// "typescript" zieht 7 und laesst die Svelte-Installation an ERESOLVE scheitern. Darum beide auf 6.
/// shortcut: typescript@6 fest, anheben, sobald svelte-language-server typescript 7 als Peer erlaubt.
const SERVERS: &[(&str, &str, &[&str], bool, &str)] = &[
    ("typescript", "typescript-language-server", &["--stdio"], true, "npm i -g typescript-language-server typescript@6"),
    ("svelte", "svelteserver", &["--stdio"], true, "npm i -g svelte-language-server typescript@6"),
    ("rust", "rust-analyzer", &[], false, "rustup component add rust-analyzer"),
    ("python", "pyright-langserver", &["--stdio"], true, "npm i -g pyright"),
    ("go", "gopls", &[], false, "go install golang.org/x/tools/gopls@latest"),
    // Ohne --background-index: sonst legt clangd .cache/ ins Projekt.
    ("clangd", "clangd", &[], false, "Xcode Command Line Tools, LLVM oder Paketmanager (clangd)"),
    ("csharp", "csharp-ls", &[], false, "dotnet tool install -g csharp-ls"),
    ("swift", "sourcekit-lsp", &[], false, "Xcode bzw. Swift-Toolchain"),
    ("json", "vscode-json-language-server", &["--stdio"], true, "npm i -g vscode-langservers-extracted"),
    ("css", "vscode-css-language-server", &["--stdio"], true, "npm i -g vscode-langservers-extracted"),
    ("html", "vscode-html-language-server", &["--stdio"], true, "npm i -g vscode-langservers-extracted"),
    ("yaml", "yaml-language-server", &["--stdio"], true, "npm i -g yaml-language-server"),
];

/// Nachrichten an das Frontend: eine LSP-Nachricht (JSON ohne Header) oder das Ende des Prozesses.
#[derive(Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Out {
    Msg { m: String },
    Exit { code: Option<i32>, err: String },
}

struct Server {
    pid: u32,
    tx: mpsc::Sender<String>,
    // uri -> Diagnostics-Liste, wie vom Server gemeldet.
    diags: Arc<Mutex<HashMap<String, Value>>>,
}

#[derive(Default)]
pub struct Lsps(Mutex<HashMap<(PathBuf, String), Server>>);

pub(crate) fn guard<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Lsps {
    pub fn kill_all(&self) {
        for (_, s) in guard(&self.0).drain() {
            crate::kill_tree(s.pid);
        }
    }

    /// Format wie getDiagnostics der VS-Code-Extension: [{uri, diagnostics:[{message, severity, range, source, code}]}].
    pub fn diagnostics(&self, repo: &str, uri: Option<&str>) -> Value {
        let Ok(root) = Path::new(repo).canonicalize() else { return json!([]) };
        let want = uri.map(norm);
        let mut out = Vec::new();
        for ((r, _), s) in guard(&self.0).iter() {
            if *r != root {
                continue;
            }
            for (u, list) in guard(&s.diags).iter() {
                if want.as_ref().is_some_and(|w| *w != norm(u)) {
                    continue;
                }
                let diagnostics: Vec<Value> = list
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|d| {
                        let mut d = d.clone();
                        d["severity"] = severity(d["severity"].as_u64()).into();
                        d
                    })
                    .collect();
                out.push(json!({ "uri": u, "diagnostics": diagnostics }));
            }
        }
        Value::Array(out)
    }
}

pub(crate) fn severity(n: Option<u64>) -> &'static str {
    match n {
        Some(2) => "Warning",
        Some(3) => "Information",
        Some(4) => "Hint",
        _ => "Error",
    }
}

/// file-URI -> Pfad, damit unterschiedliche Kodierungen (c%3A, Leerzeichen) gleich vergleichen.
pub(crate) fn norm(uri: &str) -> Option<PathBuf> {
    let p = tauri::Url::parse(uri).ok()?.to_file_path().ok()?;
    // Windows: Server melden teils "c:/dev/x" statt "C:/Dev/x" — dieselbe Datei.
    Some(if cfg!(windows) { p.to_string_lossy().to_lowercase().into() } else { p })
}

/// Obergrenzen eines Rahmens: Header und Nachricht. Begrenzen den Puffer auch gegen Server, die Unsinn schicken.
const MAX_HEAD: usize = 8 * 1024;
const MAX_BODY: usize = 64 << 20;

/// Naechste vollstaendige Nachricht aus buf entnehmen. None = noch unvollstaendig.
/// Err = kaputter Rahmen (kein Content-Length, zu gross, Header zu lang): der Puffer ist dann geleert und der
/// Datenstrom nicht mehr synchron, der Aufrufer beendet die Verbindung.
pub(crate) fn frame(buf: &mut Vec<u8>) -> Option<Result<String, String>> {
    // Nur im moeglichen Header suchen: ohne Trenner waechst der Puffer sonst unbegrenzt und jede Suche wird laenger.
    let Some(end) = buf[..buf.len().min(MAX_HEAD + 4)].windows(4).position(|w| w == b"\r\n\r\n") else {
        if buf.len() <= MAX_HEAD + 4 {
            return None;
        }
        buf.clear();
        return Some(Err(tr!("Header ohne Ende (über 8 KiB)", "Header without end (over 8 KiB)")));
    };
    let head = String::from_utf8_lossy(&buf[..end]).to_string();
    let len = head
        .lines()
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.trim().parse::<usize>().ok());
    let Some(len) = len else {
        buf.clear();
        return Some(Err(tr!("Header ohne Content-Length: {head}", "Header without Content-Length: {head}")));
    };
    if len > MAX_BODY {
        buf.clear();
        return Some(Err(tr!("Nachricht zu groß ({len} Bytes, höchstens 64 MiB)", "Message too large ({len} bytes, at most 64 MiB)")));
    }
    // Kein Ueberlauf: end <= MAX_HEAD und len <= MAX_BODY.
    let total = end + 4 + len;
    if buf.len() < total {
        return None;
    }
    let body = String::from_utf8_lossy(&buf[end + 4..total]).into_owned();
    buf.drain(..total);
    Some(Ok(body))
}

/// publishDiagnostics im Cache nachfuehren; leere Liste = Datei ohne Befund.
fn remember(diags: &Mutex<HashMap<String, Value>>, msg: &str) {
    // Billiger Vorfilter: die meisten Nachrichten sind Antworten.
    if !msg.contains("textDocument/publishDiagnostics") {
        return;
    }
    let Ok(v) = serde_json::from_str::<Value>(msg) else { return };
    if v["method"] != "textDocument/publishDiagnostics" {
        return;
    }
    let Some(uri) = v["params"]["uri"].as_str() else { return };
    let list = &v["params"]["diagnostics"];
    let mut d = guard(diags);
    if list.as_array().is_none_or(|l| l.is_empty()) {
        d.remove(uri);
    } else {
        d.insert(uri.to_string(), list.clone());
    }
}

/// node_modules/.bin/<tool> ab cwd aufwaerts bis zum Projektordner (Windows: .cmd/.exe).
pub(crate) fn local_bin(repo: &Path, cwd: &Path, tool: &str, windows: bool, exists: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    // Windows: npm/pnpm legen .cmd-Shims an, bun .exe
    let exes = crate::deps::exe_names(tool, windows);
    cwd.ancestors()
        .take_while(|d| d.starts_with(repo))
        .flat_map(|d| exes.iter().map(move |e| d.join("node_modules").join(".bin").join(e)))
        .find(|p| exists(p))
}

/// Projekt-node_modules, PATH, dann die Ordner, in die install() legt (App-eigenes npm-Prefix, cargo, go, dotnet).
fn resolve(root: &Path, cmd: &str, npm: bool, own: &Path) -> Option<PathBuf> {
    let local = npm.then(|| local_bin(root, root, cmd, cfg!(windows), Path::is_file)).flatten();
    let home = PathBuf::from(std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default());
    let env = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    let gobin = env("GOBIN").unwrap_or_else(|| env("GOPATH").unwrap_or_else(|| home.join("go")).join("bin"));
    let cargo = env("CARGO_HOME").unwrap_or_else(|| home.join(".cargo")).join("bin");
    // LLVM-Installer (Windows) traegt clangd nur optional in den PATH ein.
    let llvm = env("ProgramFiles").unwrap_or_default().join("LLVM").join("bin");
    let dirs = [own.join("node_modules").join(".bin"), cargo, gobin, home.join(".dotnet").join("tools"), llvm];
    local.or_else(|| crate::deps::which(cmd)).or_else(|| dirs.iter().find_map(|d| crate::deps::exe_in(d, cmd)))
}

/// Installs from before the typescript@6 pin pulled typescript 7, which has no lib/tsserver.js:
/// typescript-language-server then fails every initialize. Reinstalling with the pinned hint repairs it.
fn stale_typescript(key: &str, own: &Path) -> bool {
    let ts = own.join("node_modules").join("typescript");
    matches!(key, "typescript" | "svelte") && ts.join("package.json").is_file() && !ts.join("lib").join("tsserver.js").is_file()
}

const SVELTE_TS_PLUGIN: &str = "typescript-svelte-plugin";

/// Svelte config next to the project, or svelte in package.json.
fn svelte_project(root: &Path) -> bool {
    ["svelte.config.js", "svelte.config.ts", "svelte.config.mjs"].iter().any(|f| root.join(f).is_file())
        || std::fs::read_to_string(root.join("package.json")).is_ok_and(|p| p.contains("\"svelte\""))
}

/// Automatische Installation aus dem Hinweistext: "npm i -g a b" ins App-eigene Prefix (kein sudo, kein globales
/// Paket), rustup/go/dotnet wie angegeben. None = nur von Hand (clangd, sourcekit-lsp) oder Werkzeug fehlt.
fn install_cmd(hint: &str, own: &Path) -> Option<(PathBuf, Vec<String>)> {
    let words: Vec<&str> = hint.split_whitespace().collect();
    let (prog, args): (&str, Vec<String>) = match words.as_slice() {
        ["npm", "i", "-g", pkgs @ ..] => {
            let mut a: Vec<String> = ["install", "--no-audit", "--no-fund", "--prefix"].map(String::from).to_vec();
            a.push(own.to_string_lossy().into_owned());
            a.extend(pkgs.iter().map(|p| p.to_string()));
            ("npm", a)
        }
        [p @ ("rustup" | "go" | "dotnet"), rest @ ..] => (p, rest.iter().map(|w| w.to_string()).collect()),
        _ => return None,
    };
    Some((crate::deps::which(prog)?, args))
}

/// Eine Installation zur Zeit: json/css/html teilen sich ein npm-Paket und dasselbe Prefix.
static INSTALL: Mutex<()> = Mutex::new(());

fn install(cmd: &str, hint: &str, own: &Path) -> Result<(), String> {
    let (prog, args) = install_cmd(hint, own).ok_or_else(|| tr!("{cmd} nicht gefunden. Installieren: {hint}", "{cmd} not found. Install: {hint}"))?;
    let _lock = guard(&INSTALL);
    std::fs::create_dir_all(own).map_err(|e| e.to_string())?;
    let fail = |e: String| tr!("Installation von {cmd} fehlgeschlagen: {e}", "Installing {cmd} failed: {e}");
    let mut c = crate::quiet(&prog.to_string_lossy());
    c.args(&args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    // Eigene Gruppe, sonst trifft kill_tree beim Zeitlimit unter Unix nichts und wait() haelt den Lock ewig.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut c, 0);
    let mut child = c.spawn().map_err(|e| fail(e.to_string()))?;
    // stderr nebenher lesen, sonst blockiert ein volles Pipe den Prozess.
    let mut pipe = child.stderr.take();
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(p) = pipe.as_mut() {
            let _ = p.read_to_string(&mut s);
        }
        s
    });
    // Haengendes Netz darf den INSTALL-Lock nicht ewig halten.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(300);
    let status = loop {
        if let Some(s) = child.try_wait().map_err(|e| fail(e.to_string()))? {
            break s;
        }
        if std::time::Instant::now() > deadline {
            crate::kill_tree(child.id());
            let _ = child.kill();
            let _ = child.wait();
            return Err(fail(tr!("Zeitüberschreitung nach 5 Minuten", "Timed out after 5 minutes")));
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    };
    let err = reader.join().unwrap_or_default();
    if !status.success() {
        return Err(tr!("Installation von {cmd} fehlgeschlagen ({hint}):\n{}", "Installing {cmd} failed ({hint}):\n{}", install_reason(&err)));
    }
    Ok(())
}

/// Grund aus der Fehlerausgabe: npm endet mit leeren "npm error"-Zeilen und dem Log-Pfad, darum die ersten
/// Zeilen mit Inhalt nehmen (Code und Meldung) statt der letzten.
fn install_reason(err: &str) -> String {
    let lines: Vec<&str> = err
        .lines()
        .map(|l| l.trim_start_matches("npm error").trim_start_matches("npm ERR!").trim())
        .filter(|l| !l.is_empty() && !l.starts_with("A complete log of this run"))
        .take(4)
        .collect();
    if lines.is_empty() { tr!("keine Fehlerausgabe", "no error output") } else { lines.join("\n") }
}

/// rustup legt rust-analyzer als Proxy an, auch wenn die Komponente fehlt: dann startet er nicht.
/// Einmal vorhanden, bleibt es so: nicht bei jedem Serverstart erneut rustup fragen.
fn rust_analyzer_missing() -> bool {
    static OK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if OK.load(std::sync::atomic::Ordering::Relaxed) {
        return false;
    }
    let missing = crate::deps::which("rustup").is_some_and(|r| !crate::quiet(&r.to_string_lossy()).args(["which", "rust-analyzer"]).stdin(Stdio::null()).output().is_ok_and(|o| o.status.success()));
    OK.store(!missing, std::sync::atomic::Ordering::Relaxed);
    missing
}

/// Windows: canonicalize() liefert "\\?\C:\..."; cmd.exe (.cmd-Shims) und dotnet koennen damit nichts anfangen.
pub(crate) fn plain(p: PathBuf) -> PathBuf {
    match p.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(rest) if !rest.starts_with("UNC") => PathBuf::from(rest),
        _ => p,
    }
}

/// Server fuer das Projekt starten; laeuft schon einer, wird er ersetzt (Webview neu geladen: kein Leck).
#[tauri::command]
pub async fn lsp_start(app: AppHandle, repo: String, server: String, on: Channel<Out>) -> Result<(), String> {
    crate::git::blocking(move || start(app, &repo, &server, on)).await
}

fn start<R: Runtime>(app: AppHandle<R>, repo: &str, server: &str, on: Channel<Out>) -> Result<(), String> {
    let root = Path::new(repo).canonicalize().map_err(|e| tr!("Projekt nicht gefunden: {e}", "Project not found: {e}"))?;
    let &(key, cmd, args, npm, hint) =
        SERVERS.iter().find(|s| s.0 == server).ok_or_else(|| tr!("Unbekannter Language-Server: {server}", "Unknown language server: {server}"))?;
    // Only the hints that are prose, not install commands, have German text.
    let hint = match hint {
        _ if !crate::l10n::en() => hint,
        "Xcode Command Line Tools, LLVM oder Paketmanager (clangd)" => "Xcode Command Line Tools, LLVM or package manager (clangd)",
        "Xcode bzw. Swift-Toolchain" => "Xcode or Swift toolchain",
        _ => hint,
    };
    let own = app.path().app_data_dir().map_err(|e| e.to_string())?.join("lsp");
    let prog = match resolve(&root, cmd, npm, &own) {
        Some(p) if !(key == "rust" && rust_analyzer_missing()) && !stale_typescript(key, &own) => p,
        // Fehlt: selbst installieren (der Nutzer hat Language-Server fuer das Projekt schon freigegeben).
        _ => {
            install(cmd, hint, &own)?;
            resolve(&root, cmd, npm, &own).ok_or_else(|| tr!("{cmd} nach der Installation nicht gefunden. Von Hand: {hint}", "{cmd} not found after installation. Manually: {hint}"))?
        }
    };

    // tsserver needs typescript-svelte-plugin (initOptions in src/lib/inlay.logic.ts) to see named exports of .svelte
    // files in .ts files. Best effort: without it the server still runs, only those imports show false errors.
    // Once per run: offline, npm would delay every start.
    static TRIED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if key == "typescript"
        && svelte_project(&root)
        && !own.join("node_modules").join(SVELTE_TS_PLUGIN).is_dir()
        && !TRIED.swap(true, std::sync::atomic::Ordering::Relaxed)
    {
        let _ = install(SVELTE_TS_PLUGIN, &format!("npm i -g {SVELTE_TS_PLUGIN}"), &own);
    }

    let state = app.state::<Lsps>();
    let id = (root.clone(), key.to_string());
    // Eigenes let: der Guard faellt vor kill_tree, lsp_send wartet nicht auf das Beenden.
    let old = guard(&state.0).remove(&id);
    if let Some(old) = old {
        crate::kill_tree(old.pid);
    }
    let mut c = crate::quiet(&plain(prog).to_string_lossy());
    c.args(args).current_dir(plain(root.clone())).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // dotnet-Tools (csharp-ls) suchen die Runtime nur am Standardort; bei ~/.dotnet, %LOCALAPPDATA% oder Homebrew braucht es DOTNET_ROOT.
    if key == "csharp" && std::env::var_os("DOTNET_ROOT").is_none() {
        if let Some(d) = crate::deps::which("dotnet").and_then(|p| p.canonicalize().ok()).and_then(|p| p.parent().map(|d| plain(d.to_path_buf()))) {
            c.env("DOTNET_ROOT", d);
        }
    }
    // Eigene Gruppe: kill_tree trifft auch Kinder (tsserver, Proc-Macro-Server).
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut c, 0);
    let mut child = c.spawn().map_err(|e| tr!("{cmd} konnte nicht gestartet werden: {e}", "{cmd} could not be started: {e}"))?;
    let pid = child.id();
    let (mut stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    let (tx, rx) = mpsc::channel::<String>();
    let diags = Arc::new(Mutex::new(HashMap::new()));
    // Eintrag vor den Threads: ein sofort endender Prozess raeumt sonst einen Eintrag ab, den es noch nicht gibt.
    guard(&state.0).insert(id.clone(), Server { pid, tx, diags: diags.clone() });

    std::thread::spawn(move || {
        let Some(w) = stdin.as_mut() else { return };
        for m in rx {
            let ok = write!(w, "Content-Length: {}\r\n\r\n", m.len()).and_then(|()| w.write_all(m.as_bytes())).and_then(|()| w.flush());
            if ok.is_err() {
                return;
            }
        }
    });
    let out = Arc::new(on);
    // Letzte Zeilen von stderr fuer die Meldung, falls der Server abstuerzt.
    let tail = Arc::new(Mutex::new(Vec::<String>::new()));
    let reader = {
        let (out, tail) = (out.clone(), tail.clone());
        std::thread::spawn(move || {
            let Some(mut r) = stdout else { return };
            let (mut buf, mut chunk) = (Vec::new(), vec![0u8; 64 << 10]);
            while let Ok(n @ 1..) = r.read(&mut chunk) {
                buf.extend_from_slice(&chunk[..n]);
                while let Some(m) = frame(&mut buf) {
                    let m = match m {
                        Ok(m) => m,
                        // Kaputter Rahmen: Server beenden (sonst gilt er weiter als laufend); der Waechter meldet das Ende samt Grund.
                        Err(e) => {
                            guard(&tail).push(e);
                            crate::kill_tree(pid);
                            return;
                        }
                    };
                    remember(&diags, &m);
                    if out.send(Out::Msg { m }).is_err() {
                        return;
                    }
                }
            }
        })
    };
    let errs = {
        let tail = tail.clone();
        std::thread::spawn(move || {
            let Some(mut e) = stderr else { return };
            // Bytes statt lines(): kein UTF-8 (Windows-Codepage) beendete sonst das Lesen, der volle Pipe-Puffer blockiert den Server.
            // Zeilen hoechstens 64 KiB (lines_take), in der Meldung gekuerzt: eine Zeile ohne Ende fuellte sonst den Speicher.
            let (mut buf, mut chunk) = (Vec::new(), vec![0u8; 64 << 10]);
            while let Ok(n @ 1..) = e.read(&mut chunk) {
                buf.extend_from_slice(&chunk[..n]);
                let mut t = guard(&tail);
                for line in crate::plugin_proc::lines_take(&mut buf) {
                    t.push(line.trim_end().chars().take(2000).collect());
                }
                let over = t.len().saturating_sub(20);
                t.drain(..over);
            }
        })
    };
    std::thread::spawn(move || {
        let code = child.wait().ok().and_then(|s| s.code());
        // Letzte Ausgabe und stderr-Tail abwarten; haelt ein Enkel die Pipes offen, nicht ewig (sonst nie Exit).
        for _ in 0..20 {
            if reader.is_finished() && errs.is_finished() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let state = app.state::<Lsps>();
        let mut map = guard(&state.0);
        // Nur den eigenen Eintrag: nach einem Neustart gehoert der Schluessel schon dem neuen Prozess.
        if map.get(&id).is_some_and(|s| s.pid == pid) {
            map.remove(&id);
        }
        drop(map);
        let tail = guard(&tail).join("\n");
        let err = tr!("{cmd} beendet (Code {}). {tail}\nPrüfen/Installieren: {hint}", "{cmd} exited (code {}). {tail}\nCheck/install: {hint}", code.map_or("–".into(), |c| c.to_string()));
        let _ = out.send(Out::Exit { code, err });
    });
    Ok(())
}

/// Nachricht an den Server. Synchron und nur eine Queue: die Reihenfolge bestimmt das Frontend (serielle Kette).
#[tauri::command]
pub fn lsp_send(app: AppHandle, repo: String, server: String, msg: String) -> Result<(), String> {
    send(&app, &repo, server, msg)
}

fn send<R: Runtime>(app: &AppHandle<R>, repo: &str, server: String, msg: String) -> Result<(), String> {
    let root = Path::new(repo).canonicalize().map_err(|e| e.to_string())?;
    let state = app.state::<Lsps>();
    let map = guard(&state.0);
    let s = map.get(&(root, server)).ok_or_else(|| tr!("Language-Server läuft nicht", "Language server is not running"))?;
    s.tx.send(msg).map_err(|_| tr!("Language-Server läuft nicht", "Language server is not running"))
}

/// Server beenden (Projekt geschlossen). Unbekannt: nichts. Async: kill_tree wartet (taskkill), nicht auf dem Main-Thread.
#[tauri::command]
pub async fn lsp_stop(app: AppHandle, repo: String, server: String) -> Result<(), String> {
    crate::git::blocking(move || {
        stop(&app, &repo, server);
        Ok(())
    })
    .await
}

fn stop<R: Runtime>(app: &AppHandle<R>, repo: &str, server: String) {
    // Ordner schon weg: der Schluessel ist meist der Pfad selbst.
    let root = Path::new(repo).canonicalize().unwrap_or_else(|_| repo.into());
    let s = guard(&app.state::<Lsps>().0).remove(&(root, server));
    if let Some(s) = s {
        crate::kill_tree(s.pid);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lokales_binary_nur_im_projekt() {
        let repo = Path::new("/r");
        let any = |_: &Path| true;
        assert_eq!(local_bin(repo, Path::new("/r/a/b"), "jest", false, any).unwrap(), Path::new("/r/a/b/node_modules/.bin/jest"));
        let only_home = |p: &Path| p == Path::new("/node_modules/.bin/jest");
        assert_eq!(local_bin(repo, Path::new("/r/a"), "jest", false, only_home), None);
    }

    fn msg(body: &str) -> Vec<u8> {
        format!("Content-Length: {}\r\n\r\n{body}", body.len()).into_bytes()
    }

    #[test]
    fn typescript_7_im_prefix_gilt_als_kaputt() {
        let own = std::env::temp_dir().join(format!("ocui-lsp-ts-{}", std::process::id()));
        let ts = own.join("node_modules").join("typescript");
        std::fs::create_dir_all(ts.join("lib")).unwrap();
        assert!(!stale_typescript("typescript", &own), "no typescript at all is not stale");
        std::fs::write(ts.join("package.json"), "{}").unwrap();
        assert!(stale_typescript("typescript", &own));
        assert!(stale_typescript("svelte", &own));
        assert!(!stale_typescript("python", &own));
        std::fs::write(ts.join("lib").join("tsserver.js"), "").unwrap();
        assert!(!stale_typescript("typescript", &own));
        let _ = std::fs::remove_dir_all(&own);
    }

    #[test]
    fn erkennt_svelte_projekt() {
        let dir = std::env::temp_dir().join(format!("ocui-lsp-svelte-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!svelte_project(&dir));
        std::fs::write(dir.join("package.json"), r#"{"dependencies":{"react":"1"}}"#).unwrap();
        assert!(!svelte_project(&dir));
        std::fs::write(dir.join("package.json"), r#"{"devDependencies":{"svelte":"5"}}"#).unwrap();
        assert!(svelte_project(&dir));
        std::fs::remove_file(dir.join("package.json")).unwrap();
        std::fs::write(dir.join("svelte.config.js"), "").unwrap();
        assert!(svelte_project(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn frame_zerlegt_nachrichten() {
        let mut b = [msg(r#"{"a":1}"#), msg(r#"{"b":"ä"}"#)].concat();
        assert_eq!(frame(&mut b), Some(Ok(r#"{"a":1}"#.into())));
        assert_eq!(frame(&mut b), Some(Ok(r#"{"b":"ä"}"#.into())));
        assert_eq!(frame(&mut b), None);
        assert!(b.is_empty());
        // Ueber zwei Reads verteilt, mit weiterem Header.
        let full = b"Content-Type: x\r\ncontent-length: 2\r\n\r\n{}".to_vec();
        let mut b = full[..10].to_vec();
        assert_eq!(frame(&mut b), None);
        b.extend_from_slice(&full[10..]);
        assert_eq!(frame(&mut b), Some(Ok("{}".into())));
        let mut b = b"X: 1\r\n\r\n".to_vec();
        assert!(matches!(frame(&mut b), Some(Err(_))));
        assert!(b.is_empty());
    }

    #[test]
    fn frame_ohne_ueberlauf_und_begrenzt() {
        // usize::MAX lief frueher in `end + 4 + len` ueber (Panic, mit panic = "abort" das Ende der App).
        for len in [u64::MAX.to_string(), (MAX_BODY + 1).to_string(), "99999999999999999999999".into()] {
            let mut b = format!("Content-Length: {len}\r\n\r\n{{}}").into_bytes();
            assert!(matches!(frame(&mut b), Some(Err(_))), "{len}");
            assert!(b.is_empty());
        }
        // Ohne Header-Ende: bis 8 KiB warten, danach Fehler statt endlos puffern.
        let mut b = vec![b'x'; MAX_HEAD];
        assert_eq!(frame(&mut b), None);
        b.extend_from_slice(&[b'x'; 5]);
        assert!(matches!(frame(&mut b), Some(Err(_))));
        assert!(b.is_empty());
        // Groesste erlaubte Laenge: unvollstaendig, kein Fehler.
        let mut b = format!("Content-Length: {MAX_BODY}\r\n\r\nab").into_bytes();
        assert_eq!(frame(&mut b), None);
    }

    #[test]
    fn install_aus_hinweis() {
        let own = Path::new("/tmp/lsp");
        if crate::deps::which("npm").is_some() {
            let (_, a) = install_cmd("npm i -g typescript-language-server typescript", own).unwrap();
            assert_eq!(a, ["install", "--no-audit", "--no-fund", "--prefix", "/tmp/lsp", "typescript-language-server", "typescript"]);
        }
        if crate::deps::which("rustup").is_some() {
            assert_eq!(install_cmd("rustup component add rust-analyzer", own).unwrap().1, ["component", "add", "rust-analyzer"]);
        }
        // Von Hand: nichts Automatisches.
        assert!(install_cmd("Xcode bzw. Swift-Toolchain", own).is_none());
        assert!(install_cmd("Xcode Command Line Tools, LLVM oder Paketmanager (clangd)", own).is_none());
    }

    #[test]
    fn install_grund_ohne_npm_rauschen() {
        let npm = "npm error code EPERM\nnpm error syscall rename\nnpm error\nnpm error The operation was rejected.\nnpm error A complete log of this run can be found in: C:\\x.log\n";
        assert_eq!(install_reason(npm), "code EPERM\nsyscall rename\nThe operation was rejected.");
        assert_eq!(install_reason("npm ERR! code E404\nnpm ERR! 404 Not Found\n"), "code E404\n404 Not Found");
        assert_eq!(install_reason("go: no network\n"), "go: no network");
        assert_eq!(install_reason("npm error\n\n"), "keine Fehlerausgabe");
    }

    /// Echter Server (clangd, fehlt er: uebersprungen): Start, Framing in beide Richtungen, Diagnostics-Cache, Stopp.
    #[test]
    fn clangd_meldet_fehler() {
        if crate::deps::which("clangd").is_none() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("ocui-lsp-clangd-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.canonicalize().unwrap();
        let app = tauri::test::mock_builder().manage(Lsps::default()).build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        let (tx, rx) = mpsc::channel::<String>();
        let on = Channel::new(move |b| {
            if let tauri::ipc::InvokeResponseBody::Json(j) = b {
                let o: Value = serde_json::from_str(&j).unwrap();
                let _ = tx.send(o["m"].as_str().unwrap_or_default().to_string());
            }
            Ok(())
        });
        let repo = root.to_string_lossy().into_owned();
        start(app.handle().clone(), &repo, "clangd", on).unwrap();
        let send = |m: Value| send(app.handle(), &repo, "clangd".into(), m.to_string()).unwrap();
        let uri = tauri::Url::from_file_path(root.join("a.c")).unwrap().to_string();
        send(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "processId": null, "rootUri": tauri::Url::from_file_path(&root).unwrap().to_string(), "capabilities": {} } }));
        send(json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }));
        send(json!({ "jsonrpc": "2.0", "method": "textDocument/didOpen", "params": { "textDocument": { "uri": uri, "languageId": "c", "version": 0, "text": "int main(void) { return x; }\n" } } }));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let mut got_init = false;
        while std::time::Instant::now() < deadline {
            let Ok(m) = rx.recv_timeout(std::time::Duration::from_secs(1)) else { continue };
            got_init |= m.contains(r#""id":1"#) && m.contains("capabilities");
            if m.contains("publishDiagnostics") && m.contains("undeclared") {
                break;
            }
        }
        assert!(got_init);
        let d = app.state::<Lsps>().diagnostics(&repo, Some(&uri));
        assert_eq!(d[0]["diagnostics"][0]["severity"], "Error", "{d}");
        stop(app.handle(), &repo, "clangd".into());
        assert_eq!(app.state::<Lsps>().diagnostics(&repo, None), json!([]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn diagnostics_im_vs_code_format() {
        let dir = std::env::temp_dir().join(format!("ocui-lsp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.canonicalize().unwrap();
        let lsps = Lsps::default();
        let diags = Arc::new(Mutex::new(HashMap::new()));
        let file = tauri::Url::from_file_path(root.join("a b.rs")).unwrap().to_string();
        let pub_ = |list: Value| {
            json!({ "jsonrpc": "2.0", "method": "textDocument/publishDiagnostics", "params": { "uri": file, "diagnostics": list } }).to_string()
        };
        let d = |sev: Option<u64>| json!({ "message": "m", "severity": sev, "range": { "start": { "line": 1, "character": 0 }, "end": { "line": 1, "character": 2 } } });
        remember(&diags, &pub_(json!([d(Some(1)), d(Some(2)), d(Some(3)), d(Some(4)), d(None)])));
        guard(&lsps.0).insert((root.clone(), "rust".into()), Server { pid: 0, tx: mpsc::channel().0, diags: diags.clone() });

        let all = lsps.diagnostics(&root.to_string_lossy(), None);
        let sev: Vec<_> = all[0]["diagnostics"].as_array().unwrap().iter().map(|d| d["severity"].clone()).collect();
        assert_eq!(sev, ["Error", "Warning", "Information", "Hint", "Error"]);
        assert_eq!(all[0]["diagnostics"][0]["range"]["start"]["line"], 1);
        // Andere Kodierung derselben Datei, fremde Datei, fremdes Projekt.
        let other = file.replace("a%20b", "a b");
        assert_eq!(lsps.diagnostics(&root.to_string_lossy(), Some(&other)).as_array().unwrap().len(), 1);
        let foreign = tauri::Url::from_file_path(root.join("x.rs")).unwrap().to_string();
        assert_eq!(lsps.diagnostics(&root.to_string_lossy(), Some(&foreign)), json!([]));
        assert_eq!(lsps.diagnostics(&std::env::temp_dir().to_string_lossy(), None), json!([]));
        // Leere Liste loescht.
        remember(&diags, &pub_(json!([])));
        assert_eq!(lsps.diagnostics(&root.to_string_lossy(), None), json!([]));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
