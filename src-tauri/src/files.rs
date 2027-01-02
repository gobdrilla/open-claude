//! Dateizugriff fuer den eingebauten Editor: Baum, Lesen, Schreiben mit Konflikterkennung.
//! Alle Pfade sind relativ zum Repo und werden gegen Ausbruch geprueft (`..`, `.git`, Symlinks).

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::git::{blocking, exec, git, inside};

/// Groessere Dateien bremsen den Editor aus und sind fast nie Quelltext.
const MAX_BYTES: u64 = 5 * 1024 * 1024;
const BOM: &str = "\u{feff}";

#[derive(Serialize)]
pub struct Entry {
    name: String,
    dir: bool,
    /// Von git ignoriert (node_modules, target ...): der Baum zeigt sie gedimmt.
    ignored: bool,
}

#[derive(Serialize, Debug)]
pub struct FileText {
    /// Immer mit LF und ohne BOM; `crlf`/`bom` stellen das Original beim Schreiben wieder her.
    content: String,
    crlf: bool,
    bom: bool,
    mtime: u64,
}

/// Plugin-Ablage in den App-Daten (Plugins, ihre Daten, Freigaben, SHA-Lockdatei, Protokolle) und keybindings.json (keys.rs),
/// beim Start gesetzt (lib.rs).
static LOCKED: OnceLock<Vec<PathBuf>> = OnceLock::new();

pub(crate) fn lock_app_data(app_data: &Path) {
    let _ = std::fs::create_dir_all(app_data);
    let base = app_data.canonicalize().unwrap_or_else(|_| app_data.to_path_buf());
    let _ = LOCKED.set(["plugins", "plugin-data", "plugin-grants.json", "plugin-grants.json.tmp", "plugin-denials.json", "plugin-denials.json.tmp", "plugin-mcp-grants.json", "plugin-mcp-grants.json.tmp", "plugins.lock.json", "plugins.lock.json.tmp", "plugin-logs", "keybindings.json", "keybindings.json.tmp"].iter().map(|n| base.join(n)).collect());
}

/// Windows vergleicht ohne Gross-/Kleinschreibung (der noch nicht vorhandene Teil ist nicht kanonisch).
fn low(p: &Path) -> PathBuf {
    PathBuf::from(if cfg!(windows) { p.to_string_lossy().to_lowercase() } else { p.to_string_lossy().into_owned() })
}

/// Gehoert zur Plugin-Ablage (kanonischer Pfad erwartet).
pub(crate) fn locked(p: &Path) -> bool {
    let Some(l) = LOCKED.get() else { return false };
    let q = low(p);
    l.iter().any(|d| q.starts_with(low(d))) || aliased(p, l)
}

/// Nicht-lokale Pfade (\\localhost\C$\..., auch \\?\UNC\...) kanonisiert Windows nicht aufs Laufwerk, der Pfadvergleich
/// greift dort nicht: dann zaehlt "<App-Datenordner>\<gesperrter Eintrag>" an beliebiger Stelle.
/// shortcut: eine eigens angelegte Freigabe direkt auf den App-Datenordner faellt durch; bei Bedarf Dateiidentitaet pruefen.
fn aliased(p: &Path, l: &[PathBuf]) -> bool {
    if local_disk(&p.to_string_lossy()) {
        return false;
    }
    let names: Vec<String> = p.components().map(|c| c.as_os_str().to_string_lossy().to_lowercase()).collect();
    l.iter().any(|d| {
        let (Some(base), Some(name)) = (d.parent().and_then(Path::file_name), d.file_name()) else { return false };
        let (base, name) = (base.to_string_lossy().to_lowercase(), name.to_string_lossy().to_lowercase());
        names.windows(2).any(|w| w[0] == base && w[1] == name)
    })
}

/// Die Ablage selbst oder ein Ordner darueber: Umbenennen oder Loeschen naehme sie mit (kanonischer Pfad erwartet).
fn holds_locked(p: &Path) -> bool {
    let Some(l) = LOCKED.get() else { return false };
    let q = low(p);
    l.iter().any(|d| low(d).starts_with(&q))
        // Ueber eine Freigabe: Vorfahren der Ablage per Dateiidentitaet (nur hier, Umbenennen/Loeschen ist selten).
        || (!local_disk(&p.to_string_lossy()) && l.iter().any(|d| d.ancestors().any(|a| same_file::is_same_file(p, a).unwrap_or(false))))
}

/// Lokaler Pfad. Windows: nur mit Laufwerk (C:\..., \\?\C:\...) oder ab Wurzel des aktuellen Laufwerks. UNC (auch "/\host",
/// \\?\UNC) und Geraetepfade oeffnen beim Zugriff eine SMB/WebDAV-Verbindung, Windows schickt dabei den NTLM-Hash mit.
pub(crate) fn local_disk(p: &str) -> bool {
    if !cfg!(windows) {
        return true;
    }
    let b = p.as_bytes();
    match Path::new(p).components().next() {
        Some(Component::Prefix(x)) => matches!(x.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)),
        Some(Component::RootDir) => !(b.len() > 1 && matches!(b[1], b'/' | b'\\')),
        _ => false,
    }
}

/// Pfad im Repo, der auch ueber Symlinks nicht nach draussen zeigt und nicht in der Plugin-Ablage der App liegt
/// (sonst schriebe jeder WebView-Code ueber die fs-Commands Freigaben oder Plugins an Rust vorbei; Modell A bleibt:
/// git_custom und Programme koennen es weiterhin, das hier schliesst nur den bequemsten Weg).
pub(crate) fn within(repo: &str, path: &str) -> Result<PathBuf, String> {
    let file = contained(repo, path)?;
    if locked(&real_path(&file)) {
        return Err(tr!("Geschützte App-Datei (Erweiterungen oder Tastenbelegung): {path}", "Protected app file (extensions or keybindings): {path}"));
    }
    Ok(file)
}

/// Wie within, fuer Ziele, die git ersetzt statt ihnen zu folgen: ein Symlink zaehlt selbst, nicht wohin er zeigt.
pub(crate) fn within_entry(repo: &str, path: &str) -> Result<(), String> {
    let file = inside(repo, path)?;
    if !file.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
        return within(repo, path).map(drop);
    }
    if let Some(up) = Path::new(path).parent().filter(|p| !p.as_os_str().is_empty()) {
        contained(repo, &up.to_string_lossy())?;
    }
    if let (Some(up), Some(name)) = (file.parent(), file.file_name()) {
        if locked(&real_path(up).join(name)) {
            return Err(tr!("Geschützte App-Datei (Erweiterungen oder Tastenbelegung): {path}", "Protected app file (extensions or keybindings): {path}"));
        }
    }
    Ok(())
}

/// Zielordner von Klonen und Anlegen: absolut und nicht in der Plugin-Ablage (ein Klon nach plugins/<id> waere eine
/// Installation ohne Rueckfrage). Namen wie in inside(): "plugins." legte Windows als "plugins" an.
pub(crate) fn outside_locked(dir: &str) -> Result<(), String> {
    let p = Path::new(dir);
    let root: PathBuf = p.components().take_while(|c| matches!(c, Component::Prefix(_) | Component::RootDir)).collect();
    let rest = p.strip_prefix(&root).ok().filter(|_| p.is_absolute());
    let rest = rest.ok_or_else(|| tr!("Zielordner muss ein absoluter Pfad sein: {dir}", "Target folder must be an absolute path: {dir}"))?;
    let file = inside(&root.to_string_lossy(), &rest.to_string_lossy())?;
    if locked(&real_path(&file)) {
        return Err(tr!("Geschützte App-Datei (Erweiterungen oder Tastenbelegung): {dir}", "Protected app file (extensions or keybindings): {dir}"));
    }
    unlocked_above(&file, dir)
}

/// Umbenennen/Loeschen: nicht die Plugin-Ablage samt einem Ordner darueber (z. B. repo = %APPDATA%, "com...openclaude" -> "x").
fn unlocked_above(file: &Path, path: &str) -> Result<(), String> {
    if holds_locked(&real_path(file)) {
        return Err(tr!("Geschützte App-Datei (Erweiterungen oder Tastenbelegung): {path}", "Protected app file (extensions or keybindings): {path}"));
    }
    Ok(())
}

/// Kanonischer Pfad; fuer noch nicht vorhandene Dateien der tiefste vorhandene Vorfahr plus der Rest.
fn real_path(file: &Path) -> PathBuf {
    let mut probe = file;
    loop {
        if let Ok(p) = probe.canonicalize() {
            return p.join(file.strip_prefix(probe).unwrap_or(Path::new("")));
        }
        let Some(up) = probe.parent() else { return file.to_path_buf() };
        probe = up;
    }
}

/// Wie within, ohne Sperre der Plugin-Ablage: fuer Rust selbst (plugin://-Schema, Plugin-Ordner).
pub(crate) fn contained(repo: &str, path: &str) -> Result<PathBuf, String> {
    let file = inside(repo, path)?;
    let root = Path::new(repo).canonicalize().map_err(|e| tr!("Projekt nicht gefunden: {e}", "Project not found: {e}"))?;
    // Neue Dateien gibt es noch nicht: den tiefsten vorhandenen Vorfahren pruefen.
    let mut probe = file.as_path();
    let real = loop {
        match probe.canonicalize() {
            Ok(p) => break p,
            Err(_) => probe = probe.parent().ok_or_else(|| tr!("Ungültiger Pfad: {path}", "Invalid path: {path}"))?,
        }
    };
    if !real.starts_with(&root) {
        return Err(tr!("Liegt außerhalb des Projekts: {path}", "Outside the project: {path}"));
    }
    // Symlink/Junction (unter Windows ohne Adminrechte) auf .git: der aufgeloeste Pfad muss dieselbe Regel bestehen.
    let rest = real.strip_prefix(&root).unwrap_or(Path::new(""));
    if !rest.as_os_str().is_empty() && inside(repo, &rest.to_string_lossy()).is_err() {
        return Err(tr!("Ungültiger Pfad: {path}", "Invalid path: {path}"));
    }
    Ok(file)
}

/// Umbenennen; unter Windows halten Virenscanner/Indexer frische Dateien kurz offen (PermissionDenied).
pub(crate) fn rename_retry(from: impl AsRef<Path>, to: impl AsRef<Path>) -> std::io::Result<()> {
    for _ in 0..5 {
        match std::fs::rename(&from, &to) {
            Err(e) if cfg!(windows) && e.kind() == std::io::ErrorKind::PermissionDenied => {
                std::thread::sleep(std::time::Duration::from_millis(50))
            }
            r => return r,
        }
    }
    std::fs::rename(from, to)
}

/// Millisekunden seit 1970; 0, wenn das Dateisystem keine Aenderungszeit liefert.
fn mtime(path: &Path) -> Option<u64> {
    std::fs::metadata(path).ok().map(|m| millis(&m))
}

fn millis(meta: &std::fs::Metadata) -> u64 {
    let at = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok());
    at.map_or(0, |d| d.as_millis() as u64)
}

fn list(repo: &str, dir: &str) -> Result<Vec<Entry>, String> {
    let base = if dir.is_empty() { PathBuf::from(repo) } else { within(repo, dir)? };
    let read = std::fs::read_dir(&base).map_err(|e| tr!("Ordner nicht lesbar: {e}", "Folder not readable: {e}"))?;
    let mut entries: Vec<Entry> = read
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            // metadata statt file_type: ein Symlink auf einen Ordner zaehlt als Ordner.
            let dir = std::fs::metadata(e.path()).map(|m| m.is_dir()).unwrap_or(false);
            (name != ".git").then_some(Entry { name, dir, ignored: false })
        })
        .collect();
    entries.sort_by_key(|e| (!e.dir, e.name.to_lowercase()));

    // Ein git-Aufruf fuer die ganze Ebene. Schlaegt er fehl, gilt nichts als ignoriert.
    let rel = |name: &str| if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") };
    let input = entries.iter().map(|e| rel(&e.name)).collect::<Vec<_>>().join("\0");
    if let Ok(o) = exec(git(repo).args(["check-ignore", "-z", "--stdin"]), Some(input.as_bytes())) {
        let hit = String::from_utf8_lossy(&o.stdout).into_owned();
        let hit: std::collections::HashSet<&str> = hit.split('\0').collect();
        for e in &mut entries {
            e.ignored = hit.contains(rel(&e.name).as_str());
        }
    }
    Ok(entries)
}

/// Ohne BOM, nur LF. Auch einzelne CR: CodeMirror macht daraus LF, der Puffer gaelte sonst sofort als geaendert.
fn lf(raw: &str) -> String {
    raw.strip_prefix(BOM).unwrap_or(raw).replace("\r\n", "\n").replace('\r', "\n")
}

fn read(repo: &str, path: &str) -> Result<FileText, String> {
    let file = within(repo, path)?;
    let meta = std::fs::metadata(&file).map_err(|e| tr!("{path} nicht lesbar: {e}", "{path} not readable: {e}"))?;
    if meta.len() > MAX_BYTES {
        return Err(tr!("{path} ist größer als 5 MB.", "{path} is larger than 5 MB."));
    }
    let bytes = std::fs::read(&file).map_err(|e| tr!("{path} nicht lesbar: {e}", "{path} not readable: {e}"))?;
    let raw = match String::from_utf8(bytes) {
        Ok(s) if !s.contains('\0') => s,
        _ => return Err(tr!("{path} ist binär oder kein UTF-8.", "{path} is binary or not UTF-8.")),
    };
    let bom = raw.starts_with(BOM);
    // ponytail: gemischte Zeilenenden werden beim Speichern zu CRLF vereinheitlicht.
    let crlf = raw.contains("\r\n");
    let content = lf(&raw);
    // mtime von VOR dem Lesen: schreibt jemand dazwischen, passt sie nicht zur Platte und es wird neu geladen.
    Ok(FileText { content, crlf, bom, mtime: millis(&meta) })
}

/// Schreibt nur, wenn die Datei seit dem Lesen unveraendert ist (`expected`), sonst Fehler "KONFLIKT".
/// `expected` None: die Datei darf noch nicht existieren bzw. wird bewusst ueberschrieben (`force`).
fn write(
    repo: &str,
    path: &str,
    content: &str,
    crlf: bool,
    bom: bool,
    expected: Option<u64>,
    force: bool,
) -> Result<u64, String> {
    let file = within(repo, path)?;
    // Hinter einem Symlink die echte Datei ersetzen, nicht den Link.
    let target = file.canonicalize().unwrap_or(file);
    if !force && mtime(&target) != expected {
        return Err("KONFLIKT".into());
    }
    let mut data = String::with_capacity(content.len() + 3);
    if bom {
        data.push_str(BOM);
    }
    if crlf {
        data.push_str(&content.replace('\n', "\r\n"));
    } else {
        data.push_str(content);
    }

    // Erst daneben schreiben, dann umbenennen: ein Absturz hinterlaesst nie eine halbe Datei.
    let name = target.file_name().ok_or_else(|| tr!("Ungültiger Pfad: {path}", "Invalid path: {path}"))?.to_string_lossy();
    let tmp = target.with_file_name(format!(".{name}.ocui-tmp"));
    let err = |e: std::io::Error| tr!("Konnte {path} nicht schreiben: {e}", "Could not write {path}: {e}");
    // Das Umbenennen unten fragt nicht nach den Rechten der Datei. Windows: eine schreibgeschuetzte Temp-Datei liesse sich zudem
    // weder umbenennen noch loeschen.
    if std::fs::metadata(&target).is_ok_and(|m| m.permissions().readonly()) {
        return Err(tr!("{path} ist schreibgeschützt.", "{path} is read-only."));
    }
    let done = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(data.as_bytes())?;
        f.sync_all()?;
        // Rechte (ausfuehrbar) der alten Datei behalten.
        #[cfg(unix)]
        if let Ok(meta) = std::fs::metadata(&target) {
            std::fs::set_permissions(&tmp, meta.permissions())?;
        }
        // Erst schliessen (Windows setzt die Zeit teils erst dann), dann mtime der eigenen Datei merken: sie bleibt
        // beim Umbenennen erhalten, und danach koennte schon ein anderer geschrieben haben.
        drop(f);
        let at = millis(&std::fs::metadata(&tmp)?);
        rename_retry(&tmp, &target)?;
        Ok(at)
    })();
    done.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        err(e)
    })
}

fn create(repo: &str, path: &str, dir: bool) -> Result<(), String> {
    let file = within(repo, path)?;
    let res = if dir {
        std::fs::create_dir(&file)
    } else {
        // create_new: eine vorhandene Datei wird nie geleert.
        std::fs::OpenOptions::new().write(true).create_new(true).open(&file).map(|_| ())
    };
    res.map_err(|e| tr!("Konnte {path} nicht anlegen: {e}", "Could not create {path}: {e}"))
}

fn rename(repo: &str, from: &str, to: &str) -> Result<(), String> {
    let (src, dst) = (within(repo, from)?, within(repo, to)?);
    for (p, name) in [(&src, from), (&dst, to)] {
        unlocked_above(p, name)?;
    }
    // Nur Gross-/Kleinschreibung geaendert: auf Windows/macOS ist das dieselbe Datei, unter Linux evtl. eine zweite.
    let same = || matches!((src.canonicalize(), dst.canonicalize()), (Ok(a), Ok(b)) if a == b);
    if dst.exists() && !same() {
        return Err(tr!("{to} gibt es schon.", "{to} already exists."));
    }
    std::fs::rename(&src, &dst).map_err(|e| tr!("Konnte {from} nicht umbenennen: {e}", "Could not rename {from}: {e}"))
}

/// Alle Dateien fuer Strg+P: getrackt und untracked, ohne ignorierte. Ohne Git-Repo: alle Dateien des Ordners.
fn files(repo: &str) -> Result<Vec<String>, String> {
    let o = exec(git(repo).args(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]), None);
    let mut list: Vec<String> = match o {
        Ok(o) if o.status.success() => {
            String::from_utf8_lossy(&o.stdout).split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect()
        }
        // ponytail: ohne git gibt es keine Ignore-Regeln (node_modules zaehlt mit), darum bei 20 000 Schluss.
        _ => walkdir::WalkDir::new(repo)
            .into_iter()
            .filter_entry(|e| e.file_name() != ".git")
            .flatten()
            .filter(|e| e.file_type().is_file())
            .filter_map(|e| Some(e.path().strip_prefix(repo).ok()?.to_string_lossy().replace('\\', "/")))
            .take(20_000)
            .collect(),
    };
    if cfg!(any(windows, target_os = "macos")) {
        disk_case(repo, &mut list);
    }
    list.sort();
    list.dedup();
    Ok(list)
}

/// Nur in Gross-/Kleinschreibung umbenannt: der Git-Index nennt bis zum Commit den alten Namen, auf der Platte steht der neue.
/// Ohne core.ignorecase meldet Git ihn als unversioniert.
fn disk_case(repo: &str, list: &mut [String]) {
    let o = exec(git(repo).args(["-c", "core.ignorecase=false", "ls-files", "-z", "--others", "--exclude-standard"]), None);
    let Some(o) = o.ok().filter(|o| o.status.success()) else { return };
    let text = String::from_utf8_lossy(&o.stdout);
    let known: HashSet<&str> = list.iter().map(String::as_str).collect();
    let renamed: HashMap<String, String> =
        text.split('\0').filter(|p| !p.is_empty() && !known.contains(p)).map(|p| (p.to_lowercase(), p.to_string())).collect();
    if renamed.is_empty() {
        return;
    }
    for p in list {
        if let Some(new) = renamed.get(&p.to_lowercase()) {
            p.clone_from(new);
        }
    }
}

/// Treffer der Projektsuche: Zeile ab 1, Spalte in UTF-16 (wie CodeMirror), Zeile gekuerzt.
#[derive(Serialize, Debug, PartialEq)]
pub struct Hit {
    path: String,
    line: usize,
    col: usize,
    text: String,
}

/// Suche ueber `files()`; je Zeile nur der erste Treffer. Grosse und binaere Dateien zaehlen nicht mit.
fn search(repo: &str, query: &str, regex: bool, case: bool) -> Result<Vec<Hit>, String> {
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let pat = if regex { query.to_string() } else { regex::escape(query) };
    let re = regex::RegexBuilder::new(&pat)
        .case_insensitive(!case)
        .size_limit(1 << 20)
        .build()
        .map_err(|e| tr!("Ungültiger Ausdruck: {e}", "Invalid expression: {e}"))?;
    let mut hits = Vec::new();
    for path in files(repo)? {
        let Ok(file) = within(repo, &path) else { continue };
        if std::fs::metadata(&file).map_or(true, |m| m.len() > 1 << 20) {
            continue;
        }
        let Ok(bytes) = std::fs::read(&file) else { continue };
        if bytes[..bytes.len().min(8192)].contains(&0) {
            continue;
        }
        let raw = String::from_utf8_lossy(&bytes);
        for (i, line) in raw.strip_prefix(BOM).unwrap_or(&raw).lines().enumerate() {
            let Some(m) = re.find(line) else { continue };
            let col = line[..m.start()].encode_utf16().count();
            hits.push(Hit { path: path.clone(), line: i + 1, col, text: line.trim().chars().take(200).collect() });
            // shortcut: harte Grenze, bei Bedarf paginieren
            if hits.len() >= 2000 {
                return Ok(hits);
            }
        }
    }
    Ok(hits)
}

/// Unified Diff Platte -> `content` im Format von `git diff`, damit der Frontend-Parser ihn liest.
fn diff(repo: &str, path: &str, content: &str) -> Result<String, String> {
    // Geloescht auf der Platte: gegen leer vergleichen.
    let disk = if within(repo, path)?.exists() { read(repo, path)?.content } else { String::new() };
    diff_texts(repo, path, &disk, content, false)
}

/// Unified Diff `old` -> `new` mit Kopf fuer `path`; "" wenn gleich. `zero`: ohne Kontextzeilen (Git-Gutter).
fn diff_texts(repo: &str, path: &str, old: &str, new: &str, zero: bool) -> Result<String, String> {
    static N: AtomicU32 = AtomicU32::new(0);
    if old == new {
        return Ok(String::new());
    }
    let tmp = |side: &str| {
        let n = N.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!("ocui-diff-{}-{n}-{side}", std::process::id()))
    };
    // Ungespeicherter Editor-Inhalt im gemeinsamen /tmp: nur fuer uns lesbar, nie einem fremden Symlink folgen.
    let write = |p: &Path, s: &str| -> std::io::Result<()> {
        let _ = std::fs::remove_file(p);
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
        o.open(p)?.write_all(s.as_bytes())
    };
    let (a, b) = (tmp("a"), tmp("b"));
    let res = write(&a, old)
        .and_then(|()| write(&b, new))
        .map_err(|e| tr!("Vergleich fehlgeschlagen: {e}", "Comparison failed: {e}"))
        .and_then(|()| {
            let mut cmd = git(repo);
            cmd.args(["-c", "core.autocrlf=false", "diff", "--no-index", "--no-color", "--no-ext-diff"]);
            if zero {
                cmd.arg("-U0");
            }
            exec(cmd.arg("--").arg(&a).arg(&b), None)
        });
    let _ = std::fs::remove_file(&a);
    let _ = std::fs::remove_file(&b);
    let o = res?;
    // --no-index: 1 = Unterschiede, alles darueber ist ein Fehler.
    if o.status.code() != Some(1) {
        return Err(String::from_utf8_lossy(&o.stderr).trim().to_string());
    }
    // Der Kopf nennt die Temp-Dateien: durch den Repo-Pfad ersetzen.
    let out = String::from_utf8_lossy(&o.stdout);
    let hunks = out.find("\n@@").map_or("", |i| &out[i + 1..]);
    Ok(format!("diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n{hunks}"))
}

/// Diff HEAD -> `content` ohne Kontext fuer den Git-Gutter (with `context` for showing it); normalisiert wie `read`.
fn gutter(repo: &str, path: &str, content: &str, context: bool) -> Result<String, String> {
    within(repo, path)?;
    let o = exec(git(repo).arg("show").arg(format!("HEAD:./{path}")), None)?;
    if !o.status.success() {
        // shortcut: untracked (oder kein Git, kein Commit) ohne Marken; sonst waere alles "neu".
        return Ok(String::new());
    }
    diff_texts(repo, path, &lf(&String::from_utf8_lossy(&o.stdout)), content, !context)
}

/// Bildtyp nach Endung; nur was Browser und API sicher anzeigen.
fn image_type(path: &str) -> Option<&'static str> {
    match Path::new(path).extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// Lokales Bild (absoluter Pfad, z. B. aus Claudes Markdown) als data:-URL.
#[tauri::command]
pub async fn fs_image(path: String) -> Result<String, String> {
    use base64::Engine;
    let mt = image_type(&path).ok_or_else(|| tr!("Kein Bild (png, jpg, gif, webp)", "Not an image (png, jpg, gif, webp)"))?;
    // Pfad kommt aus Claudes Markdown (Prompt-Injection moeglich): nie ins Netz.
    if !local_disk(&path) {
        return Err(tr!("Nur lokale Bilder", "Local images only"));
    }
    blocking(move || {
        if std::fs::metadata(&path).map_err(|e| e.to_string())?.len() > 50 << 20 {
            return Err(tr!("Bild groesser als 50 MB", "Image larger than 50 MB"));
        }
        let b = std::fs::read(&path).map_err(|e| e.to_string())?;
        Ok(format!("data:{mt};base64,{}", base64::engine::general_purpose::STANDARD.encode(b)))
    })
    .await
}

/// Image for the binary diff as data: URL: `rev` "HEAD", "" (index) or a commit; None = working tree.
#[tauri::command]
pub async fn git_image(repo: String, rev: Option<String>, path: String) -> Result<String, String> {
    use base64::Engine;
    let mt = image_type(&path).ok_or_else(|| tr!("Kein Bild (png, jpg, gif, webp)", "Not an image (png, jpg, gif, webp)"))?;
    blocking(move || {
        let b = match rev {
            None => {
                let file = within(&repo, &path)?;
                if std::fs::metadata(&file).map_err(|e| e.to_string())?.len() > 50 << 20 {
                    return Err(tr!("Bild groesser als 50 MB", "Image larger than 50 MB"));
                }
                std::fs::read(&file).map_err(|e| e.to_string())?
            }
            Some(rev) => {
                inside(&repo, &path)?;
                // A leading "-" would turn the spec into an option.
                if rev.starts_with('-') {
                    return Err(tr!("Ungültige Revision: {rev}", "Invalid revision: {rev}"));
                }
                let o = exec(git(&repo).arg("show").arg(format!("{rev}:./{path}")), None)?;
                if !o.status.success() {
                    return Err(String::from_utf8_lossy(&o.stderr).trim().to_string());
                }
                o.stdout
            }
        };
        Ok(format!("data:{mt};base64,{}", base64::engine::general_purpose::STANDARD.encode(b)))
    })
    .await
}

#[tauri::command]
pub async fn fs_list(repo: String, dir: String) -> Result<Vec<Entry>, String> {
    blocking(move || list(&repo, &dir)).await
}

#[tauri::command]
pub async fn fs_read(repo: String, path: String) -> Result<FileText, String> {
    blocking(move || read(&repo, &path)).await
}

#[tauri::command]
pub async fn fs_write(
    repo: String,
    path: String,
    content: String,
    crlf: bool,
    bom: bool,
    expected: Option<u64>,
    force: bool,
) -> Result<u64, String> {
    blocking(move || write(&repo, &path, &content, crlf, bom, expected, force)).await
}

/// Aenderungszeiten fuer das Polling; None = geloescht. Leerer Pfad = Projektordner.
#[tauri::command]
pub async fn fs_stat(repo: String, paths: Vec<String>) -> Result<Vec<Option<u64>>, String> {
    blocking(move || {
        Ok(paths
            .iter()
            .map(|p| if p.is_empty() { mtime(Path::new(&repo)) } else { within(&repo, p).ok().and_then(|f| mtime(&f)) })
            .collect())
    })
    .await
}

#[derive(Serialize)]
pub struct Info {
    dir: bool,
    size: u64,
    mtime: u64,
}

/// Art, Groesse und Aenderungszeit fuer ctx.fs.stat der Plugins; None = gibt es nicht.
#[tauri::command]
pub async fn fs_info(repo: String, path: String) -> Result<Option<Info>, String> {
    blocking(move || {
        let f = if path.is_empty() { PathBuf::from(&repo) } else { within(&repo, &path)? };
        Ok(std::fs::metadata(f).ok().map(|m| Info { dir: m.is_dir(), size: m.len(), mtime: millis(&m) }))
    })
    .await
}

#[tauri::command]
pub async fn fs_files(repo: String) -> Result<Vec<String>, String> {
    blocking(move || files(&repo)).await
}

#[tauri::command]
pub async fn fs_search(repo: String, query: String, regex: bool, case: bool) -> Result<Vec<Hit>, String> {
    blocking(move || search(&repo, &query, regex, case)).await
}

#[tauri::command]
pub async fn fs_diff(repo: String, path: String, content: String) -> Result<String, String> {
    blocking(move || diff(&repo, &path, &content)).await
}

#[tauri::command]
pub async fn fs_gutter(repo: String, path: String, content: String, context: Option<bool>) -> Result<String, String> {
    blocking(move || gutter(&repo, &path, &content, context.unwrap_or(false))).await
}

#[tauri::command]
pub async fn fs_create(repo: String, path: String, dir: bool) -> Result<(), String> {
    blocking(move || create(&repo, &path, dir)).await
}

#[tauri::command]
pub async fn fs_rename(repo: String, from: String, to: String) -> Result<(), String> {
    blocking(move || rename(&repo, &from, &to)).await
}

/// In den Papierkorb, damit ein Fehlklick wiederherstellbar bleibt.
#[tauri::command]
pub async fn fs_delete(repo: String, path: String) -> Result<(), String> {
    blocking(move || {
        let file = within(&repo, &path)?;
        unlocked_above(&file, &path)?;
        trash::delete(&file).map_err(|e| tr!("Löschen fehlgeschlagen: {e}", "Delete failed: {e}"))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_ablage_gesperrt() {
        let t = crate::test_util::Tmp::new("files-locked");
        let data = t.join("appdata");
        std::fs::create_dir_all(data.join("plugins/p")).unwrap();
        lock_app_data(&data);
        let repo = data.to_string_lossy().into_owned();
        // Auch ueber einen weiteren Projektordner (z. B. Home) und fuer noch nicht vorhandene Dateien.
        for p in ["plugins/p/main.js", "plugins/neu.js", "plugin-grants.json", "plugin-grants.json.tmp", "plugin-denials.json", "plugin-denials.json.tmp", "plugin-mcp-grants.json", "plugin-mcp-grants.json.tmp", "plugins.lock.json", "plugins.lock.json.tmp", "plugin-logs/p.log", "plugin-data/p/x", "keybindings.json", "keybindings.json.tmp"] {
            assert!(within(&repo, p).is_err(), "{p}");
            assert!(within(&t.to_string_lossy(), &format!("appdata/{p}")).is_err(), "{p}");
        }
        if cfg!(windows) {
            assert!(within(&repo, "PLUGIN-GRANTS.JSON").is_err());
        }
        assert!(within(&repo, "settings.json").is_ok());
        assert!(within(&repo, "plugins-alt/x").is_ok());
        let at = |p: &str| outside_locked(&data.join(p).to_string_lossy());
        assert!(at("plugins/neu").is_err() && at("plugin-data").is_err() && outside_locked("relativ/x").is_err());
        assert!(!cfg!(windows) || (at("plugins./neu").is_err() && at("plugin-grants.json::$DATA").is_err()));
        assert!(at("frei/neu").is_ok() && outside_locked(&t.join("neu").to_string_lossy()).is_ok());
        // Rust selbst liefert Plugin-Dateien weiter aus.
        assert!(contained(&data.join("plugins/p").to_string_lossy(), "main.js").is_ok());
        // Ordner darueber umbenennen oder loeschen naehme die Ablage mit.
        let parent = t.to_string_lossy().into_owned();
        assert!(rename(&parent, "appdata", "x").is_err() && data.exists());
        assert!(rename(&repo, "plugins", "y").is_err());
        assert!(unlocked_above(&data, "appdata").is_err());
        std::fs::write(data.join("frei.txt"), "x").unwrap();
        assert!(rename(&repo, "frei.txt", "frei2.txt").is_ok());
        // Windows: dieselben Dateien ueber die Loopback-Freigabe \\localhost\C$ (falls vorhanden).
        let real = data.canonicalize().unwrap().to_string_lossy().into_owned();
        if let Some(rest) = real.strip_prefix(r"\\?\C:\").filter(|_| Path::new(r"\\localhost\C$\").exists()) {
            let unc = format!(r"\\localhost\C$\{rest}");
            assert!(within(&unc, "plugin-grants.json").is_err());
            assert!(within(&unc, "plugins/p/main.js").is_err());
            assert!(within(&unc, "settings.json").is_ok());
            let up = Path::new(&unc).parent().unwrap().to_string_lossy().into_owned();
            assert!(rename(&up, "appdata", "x").is_err() && data.exists());
        }
    }

    #[test]
    fn nur_lokale_pfade() {
        assert!(local_disk(r"C:\x\a.png") && local_disk(r"\\?\C:\x") && local_disk("/x/a.png"));
        if cfg!(windows) {
            for p in [r"\\evil.com\s\x.png", "//evil.com/s/x.png", r"/\evil.com\s\x.png", r"\/evil.com/s", r"\\?\UNC\evil.com\s\x", r"\\.\C:\x", "x.png"] {
                assert!(!local_disk(p), "{p}");
            }
        }
    }

    #[test]
    fn bildtyp_nach_endung() {
        assert_eq!(image_type("/a/B.JPG"), Some("image/jpeg"));
        assert_eq!(image_type("x.webp"), Some("image/webp"));
        assert_eq!(image_type("x.svg"), None);
        assert_eq!(image_type("png"), None);
    }

    /// Temp repo with `src/`; keep the guard alive, it removes the dir on drop.
    fn tmp(name: &str) -> (crate::test_util::Tmp, String) {
        let dir = crate::test_util::Tmp::new(&format!("files-{name}"));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let s = dir.to_string_lossy().into_owned();
        (dir, s)
    }

    #[test]
    fn kein_ausbruch() {
        let (_repo, repo) = tmp("ausbruch");
        for bad in ["../x", "src/../../x", "/etc/passwd", ".git/config", "src/.git/x", ""] {
            assert!(within(&repo, bad).is_err(), "{bad}");
            assert!(write(&repo, bad, "x", false, false, None, true).is_err(), "{bad}");
        }
        assert!(within(&repo, "src/neu/tief.rs").is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn kein_ausbruch_per_symlink() {
        let (_repo, repo) = tmp("symlink");
        let (_outside, outside) = tmp("symlink-ziel");
        std::os::unix::fs::symlink(&outside, Path::new(&repo).join("raus")).unwrap();
        assert!(within(&repo, "raus/x.txt").is_err());
        assert!(write(&repo, "raus/x.txt", "x", false, false, None, true).is_err());
        assert!(!Path::new(&outside).join("x.txt").exists());
    }

    /// Junction (Windows, ohne Admin) bzw. Symlink auf .git darf .git nicht schreibbar machen.
    #[test]
    fn kein_git_per_link() {
        let (_repo, repo) = tmp("gitlink");
        let git = Path::new(&repo).join(".git");
        std::fs::create_dir_all(&git).unwrap();
        let link = Path::new(&repo).join("x");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&git, &link).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&link).arg(&git).output().unwrap().status.success());
        assert!(within(&repo, "x/config").is_err());
        assert!(write(&repo, "x/config", "x", false, false, None, true).is_err());
        assert!(!git.join("config").exists());
    }

    #[test]
    fn schreibgeschuetzt_ohne_temp_rest() {
        let (_repo, repo) = tmp("readonly");
        let file = Path::new(&repo).join("a.txt");
        std::fs::write(&file, "alt").unwrap();
        let mut p = std::fs::metadata(&file).unwrap().permissions();
        p.set_readonly(true);
        std::fs::set_permissions(&file, p).unwrap();
        assert!(write(&repo, "a.txt", "neu", false, false, None, true).is_err());
        assert!(!Path::new(&repo).join(".a.txt.ocui-tmp").exists());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "alt");
    }

    #[test]
    fn crlf_und_bom_bleiben() {
        let (_repo, repo) = tmp("crlf");
        let file = Path::new(&repo).join("a.xaml");
        std::fs::write(&file, "\u{feff}<a>\r\n</a>\r\n").unwrap();
        let t = read(&repo, "a.xaml").unwrap();
        assert_eq!((t.content.as_str(), t.crlf, t.bom), ("<a>\n</a>\n", true, true));
        write(&repo, "a.xaml", "<b>\n</b>\n", t.crlf, t.bom, Some(t.mtime), false).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "\u{feff}<b>\r\n</b>\r\n");
    }

    #[test]
    fn konflikt_statt_ueberschreiben() {
        let (_repo, repo) = tmp("konflikt");
        let file = Path::new(&repo).join("a.txt");
        std::fs::write(&file, "alt").unwrap();
        let t = read(&repo, "a.txt").unwrap();
        // Jemand anderes (Claude im Terminal) schreibt dazwischen.
        let stale = Some(t.mtime.wrapping_sub(1000));
        assert_eq!(write(&repo, "a.txt", "meins", false, false, stale, false).unwrap_err(), "KONFLIKT");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "alt");
        // Datei inzwischen geloescht: ebenfalls Konflikt.
        std::fs::remove_file(&file).unwrap();
        assert_eq!(write(&repo, "a.txt", "meins", false, false, Some(t.mtime), false).unwrap_err(), "KONFLIKT");
        // Bewusst ueberschreiben geht.
        write(&repo, "a.txt", "meins", false, false, None, true).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "meins");
        assert!(!Path::new(&repo).join(".a.txt.ocui-tmp").exists());
    }

    #[test]
    fn binaer_abgelehnt_und_liste_ohne_git() {
        let (_repo, repo) = tmp("liste");
        std::fs::write(Path::new(&repo).join("b.bin"), [0u8, 159, 146, 150]).unwrap();
        std::fs::create_dir_all(Path::new(&repo).join(".git")).unwrap();
        assert!(read(&repo, "b.bin").is_err());
        let names: Vec<_> = list(&repo, "").unwrap().into_iter().map(|e| (e.name, e.dir)).collect();
        assert_eq!(names, [("src".to_string(), true), ("b.bin".to_string(), false)]);
        assert!(create(&repo, "b.bin", false).is_err());
        create(&repo, "src/neu.rs", false).unwrap();
        assert!(rename(&repo, "src/neu.rs", "b.bin").is_err());
        rename(&repo, "src/neu.rs", "src/alt.rs").unwrap();
        assert!(Path::new(&repo).join("src/alt.rs").exists());
        // Ohne Git-Repo (.git ist hier nur ein leerer Ordner) laeuft Strg+P ueber den Ordner selbst.
        assert_eq!(files(&repo).unwrap(), ["b.bin", "src/alt.rs"]);
    }

    #[test]
    fn umbenennen_nur_gross_klein() {
        let (_repo, repo) = tmp("gross");
        let at = |p: &str| Path::new(&repo).join(p);
        std::fs::write(at("readme.md"), "klein").unwrap();
        // Auf Dateisystemen mit Gross-/Kleinschreibung ist README.md eine zweite Datei und bleibt unberuehrt.
        let zwei = !at("README.md").exists();
        if zwei {
            std::fs::write(at("README.md"), "gross").unwrap();
            assert!(rename(&repo, "readme.md", "README.md").is_err());
            assert_eq!(std::fs::read_to_string(at("README.md")).unwrap(), "gross");
        } else {
            rename(&repo, "readme.md", "README.md").unwrap();
            let names: Vec<_> = list(&repo, "").unwrap().into_iter().map(|e| e.name).collect();
            assert_eq!(names, ["src", "README.md"]);
        }
    }

    /// Schnell oeffnen und Suche nennen den Namen auf der Platte, auch solange der Index noch den alten fuehrt.
    #[test]
    fn dateiliste_nach_gross_klein() {
        let (_repo, repo) = tmp("gross-index");
        let at = |p: &str| Path::new(&repo).join(p);
        std::fs::create_dir_all(at("sub")).unwrap();
        for p in ["b.txt", "sub/c.txt", "weg.txt"] {
            std::fs::write(at(p), "treffer").unwrap();
        }
        if at("B.txt").exists() {
            for args in [&["init", "-q"][..], &["add", "."]] {
                assert!(exec(git(&repo).args(args), None).unwrap().status.success());
            }
            rename(&repo, "b.txt", "B.txt").unwrap();
            rename(&repo, "sub", "Sub").unwrap();
            assert_eq!(files(&repo).unwrap(), ["B.txt", "Sub/c.txt", "weg.txt"]);
            let hits: Vec<_> = search(&repo, "treffer", false, false).unwrap().into_iter().map(|h| h.path).collect();
            assert_eq!(hits, ["B.txt", "Sub/c.txt", "weg.txt"]);
        }
    }

    #[test]
    fn einzelnes_cr_wird_lf() {
        let (_repo, repo) = tmp("cr");
        std::fs::write(Path::new(&repo).join("a.txt"), "a\rb\r\r\nc").unwrap();
        let t = read(&repo, "a.txt").unwrap();
        assert_eq!((t.content.as_str(), t.crlf), ("a\nb\n\nc", true));
    }

    #[test]
    fn mtime_passt_zur_platte() {
        let (_repo, repo) = tmp("mtime");
        let file = Path::new(&repo).join("a.txt");
        let neu = write(&repo, "a.txt", "x", false, false, None, false).unwrap();
        assert_eq!(Some(neu), mtime(&file));
        assert_eq!(read(&repo, "a.txt").unwrap().mtime, neu);
        // Mit der gelieferten mtime geht das naechste Speichern ohne Konflikt durch.
        write(&repo, "a.txt", "y", false, false, Some(neu), false).unwrap();
    }

    #[test]
    fn diff_gegen_platte() {
        let (_repo, repo) = tmp("diff");
        std::fs::write(Path::new(&repo).join("a.txt"), "eins\r\nzwei\r\n").unwrap();
        // Zeilenenden sind wie beim Lesen normalisiert: kein Unterschied.
        assert_eq!(diff(&repo, "a.txt", "eins\nzwei\n").unwrap(), "");
        let d = diff(&repo, "a.txt", "eins\ndrei\n").unwrap();
        let head = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n";
        assert!(d.starts_with(head), "{d}");
        assert!(d.contains("\n-zwei\n+drei\n"), "{d}");
        // Datei fehlt auf der Platte: alles ist neu.
        let neu = diff(&repo, "src/neu.txt", "x\n").unwrap();
        assert!(neu.contains("+++ b/src/neu.txt\n@@ -0,0 +1 @@\n+x\n"), "{neu}");
        assert!(diff(&repo, "../a.txt", "x").is_err());
    }

    #[test]
    fn gutter_gegen_head() {
        let (_repo, repo) = tmp("gutter");
        let git_ok = |args: &[&str]| assert!(exec(git(&repo).args(args), None).unwrap().status.success(), "{args:?}");
        git_ok(&["init"]);
        std::fs::write(Path::new(&repo).join("a.txt"), "eins\r\nzwei\r\ndrei\r\n").unwrap();
        git_ok(&["-c", "core.autocrlf=false", "add", "a.txt"]);
        git_ok(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]);
        // CRLF in HEAD gegen LF im Puffer: keine Aenderung.
        assert_eq!(gutter(&repo, "a.txt", "eins\nzwei\ndrei\n", false).unwrap(), "");
        let d = gutter(&repo, "a.txt", "eins\nZWEI\ndrei\n", false).unwrap();
        assert_eq!(d.matches("\n@@").count(), 1, "{d}");
        assert!(d.contains("\n@@ -2 +2 @@"), "{d}");
        // Untracked: keine Marken.
        assert_eq!(gutter(&repo, "neu.txt", "x\n", false).unwrap(), "");
        assert!(gutter(&repo, "../a.txt", "x", false).is_err());
    }

    #[test]
    fn dateiliste_ohne_ignorierte() {
        let (_repo, repo) = tmp("dateien");
        assert!(exec(git(&repo).arg("init"), None).unwrap().status.success());
        for (p, c) in [(".gitignore", "weg/\n"), ("src/b.rs", ""), ("a.txt", "")] {
            std::fs::write(Path::new(&repo).join(p), c).unwrap();
        }
        std::fs::create_dir_all(Path::new(&repo).join("weg")).unwrap();
        std::fs::write(Path::new(&repo).join("weg/x.txt"), "").unwrap();
        assert_eq!(files(&repo).unwrap(), [".gitignore", "a.txt", "src/b.rs"]);
    }

    #[test]
    fn suche_im_projekt() {
        let (_repo, repo) = tmp("suche");
        let at = |p: &str| Path::new(&repo).join(p);
        std::fs::write(at("a.rs"), "let x = a.b(1);\nAB ab\n").unwrap();
        std::fs::write(at("src/u.txt"), "äöü 😀 ziel\r\n").unwrap();
        std::fs::write(at("bin.dat"), b"ziel\0ziel").unwrap();
        let pos = |q: &str, regex: bool, case: bool| -> Vec<_> {
            search(&repo, q, regex, case).unwrap().into_iter().map(|h| (h.path, h.line, h.col)).collect()
        };
        // Ohne Regex ist `a.b(` woertlich, kein ungueltiger Ausdruck.
        assert_eq!(pos("a.b(", false, false), [("a.rs".to_string(), 1, 8)]);
        assert_eq!(pos("ab", false, true), [("a.rs".to_string(), 2, 3)]);
        assert_eq!(pos("ab", false, false), [("a.rs".to_string(), 2, 0)]);
        assert_eq!(pos(r"x\s=", true, false), [("a.rs".to_string(), 1, 4)]);
        // Binaerdatei uebersprungen; Spalte in UTF-16: "äöü " = 4, Emoji = 2.
        let h = search(&repo, "ziel", false, true).unwrap();
        assert_eq!(h, [Hit { path: "src/u.txt".into(), line: 1, col: 7, text: "äöü 😀 ziel".into() }]);
        assert!(search(&repo, "a(", true, false).is_err());
        assert!(search(&repo, "", false, false).unwrap().is_empty());
    }
}
