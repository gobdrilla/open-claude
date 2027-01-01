//! Erweiterungen aus Git (3.4): klonen, auf eine volle Commit-SHA aufloesen, pruefen und ueber den normalen Installationsweg
//! (plugins::install_dir, mit Sicherheitsfrage) installieren. Dazu die SHA-Lockdatei `plugins.lock.json`, die Suche nach Updates
//! (`git ls-remote`), die Aenderungsuebersicht eines Updates, der Unicode-Scan und `.atelier/plugins.json` der Projekte.
//!
//! Vertrauensgrenze: URL, Ref, Repo-Inhalt und Commit-Texte sind fremde Daten. Geklont wird nur ueber https, ssh und lokale
//! Pfade (`protocol.allow=never` plus ausdrueckliche Erlaubnis), ohne Hooks, Submodule, Symlinks und Prompts. Es wird nichts
//! ausgefuehrt (kein npm install), installiert wird genau die angezeigte SHA. Alles, was Dateien des Repos anfasst (checkout,
//! ls-tree, log, diff), laeuft ohne System- und Nutzer-Gitconfig: ein dort eingetragener Filter (smudge) liefe sonst schon
//! vor dem Dialog. Nur clone und ls-remote sehen die Nutzer-Config (Zugangsdaten, insteadOf).

use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::git::blocking;
use crate::plugin_proc::guard;
use crate::plugin_proc::{hidden, shown};
use crate::plugins::{install_dir, installed_manifest, read_manifest, valid_id, Origin};

const LOCK: &str = "plugins.lock.json";
/// Obergrenzen des Baums: ein Plugin ist ein gebautes Modul, kein Repo.
const MAX_FILES: usize = 5000;
const MAX_BYTES: u64 = 50 * 1024 * 1024;
/// Der Klon selbst (Verlauf eingerechnet) darf wachsen, bis er so gross ist; dann wird abgebrochen.
// shortcut: der Waechter sieht nur, was schon auf der Platte liegt; ein Server, der erst nach langer Vorarbeit sendet, wird bis dahin
// nicht bemerkt. Backstop ist das Zeitlimit T_CLONE; bei Bedarf --filter oder die Fortschrittsausgabe von git lesen.
const MAX_CLONE: u64 = 300 * 1024 * 1024;
/// Groessere Dateien scannt der Unicode-Scan nicht; der Dialog sagt, wie viele das waren.
// shortcut: Dateien ueber 2 MiB bleiben ungescannt (Bundles), bei Bedarf in Stuecken lesen.
const MAX_SCAN: u64 = 2 * 1024 * 1024;
const MAX_FINDINGS: usize = 200;
/// Zeitlimits (Sekunden): ls-remote, clone, lokale git-Befehle.
const T_REMOTE: u64 = 60;
const T_CLONE: u64 = 300;
const T_LOCAL: u64 = 120;
const NULL_DEV: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };

/// Gepinnter Stand eines Git-Plugins in der Lockdatei.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Pin {
    pub url: String,
    #[serde(rename = "ref", default)]
    pub git_ref: String,
    pub sha: String,
}

type Lock = BTreeMap<String, Pin>;

static SCP: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*:[^\s:]\S*$").unwrap());
static REF: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^[A-Za-z0-9._+][A-Za-z0-9._/+-]{0,199}$").unwrap());

// ---------- Eingaben ----------

fn bad_url() -> String {
    tr!(
        "Ungültige Git-Adresse. Erlaubt: https://…, ssh://…, git@host:pfad oder ein lokaler absoluter Pfad",
        "Invalid Git address. Allowed: https://…, ssh://…, git@host:path or a local absolute path"
    )
}

/// Nur https (ohne Zugangsdaten in der URL), ssh, scp-artig und lokale Pfade. Nie ext::, fd::, git://, http://, file://, UNC,
/// nie mit fuehrendem '-' (Option) und nie ein Host mit fuehrendem '-' (ssh liest ihn als Option).
pub(crate) fn check_url(url: &str) -> Result<(), String> {
    if url.is_empty() || url.len() > 500 || url.starts_with('-') || url.chars().any(|c| c.is_whitespace() || hidden(c)) {
        return Err(bad_url());
    }
    let authority = |rest: &str| rest.split_once('/').map(|(a, _)| a.to_string());
    let ok = if let Some(rest) = url.strip_prefix("https://") {
        authority(rest).is_some_and(|a| !a.is_empty() && !a.contains('@') && !a.starts_with('-'))
    } else if let Some(rest) = url.strip_prefix("ssh://") {
        authority(rest).is_some_and(|a| !a.starts_with('-') && a.rsplit('@').next().is_some_and(|h| !h.is_empty() && !h.starts_with('-')))
    } else if Path::new(url).is_absolute() {
        crate::files::local_disk(url)
    } else {
        SCP.is_match(url)
    };
    if ok { Ok(()) } else { Err(bad_url()) }
}

/// Leer (Standardzweig) oder ein Branch-, Tag- oder SHA-Name ohne Sonderzeichen (kein `^ ~ :` und kein fuehrendes '-').
/// "HEAD" nicht: der Standardzweig ist der leere Ref.
pub(crate) fn check_ref(r: &str) -> Result<(), String> {
    if r.is_empty() || (REF.is_match(r) && !r.contains("..") && !r.ends_with('/') && r != "HEAD") {
        Ok(())
    } else {
        Err(tr!("Ungültiger Ref (Branch, Tag oder SHA)", "Invalid ref (branch, tag or SHA)"))
    }
}

/// 7 bis 40 Hex-Zeichen, klein geschrieben.
fn hex(s: &str) -> Option<String> {
    ((7..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())).then(|| s.to_ascii_lowercase())
}

fn full_sha(s: &str) -> bool {
    s.len() == 40 && hex(s).is_some_and(|h| h == s)
}

// ---------- Lockdatei ----------

/// Tolerant: Kaputtes oder Ungueltiges (Plugin-ID, URL, Ref, SHA) wird verworfen, nie geraten.
pub(crate) fn parse_lock(text: &str) -> Lock {
    let v: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    let Some(map) = v["plugins"].as_object() else { return Lock::new() };
    map.iter()
        .filter_map(|(id, e)| {
            let p: Pin = serde_json::from_value(e.clone()).ok()?;
            (valid_id(id) && check_url(&p.url).is_ok() && check_ref(&p.git_ref).is_ok() && full_sha(&p.sha)).then(|| (id.clone(), p))
        })
        .collect()
}

fn lock_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join(LOCK))
}

/// Fehlt die Datei, ist die Lockdatei leer. Jeder andere Lesefehler und kaputtes JSON sind Fehler: sonst schriebe der
/// naechste lock_set eine fast leere Datei darueber und alle Pins gingen still verloren.
fn try_read_lock(app: &AppHandle) -> Result<Lock, String> {
    match std::fs::read_to_string(lock_file(app)?) {
        Ok(t) if serde_json::from_str::<Value>(&t).is_ok() => Ok(parse_lock(&t)),
        Ok(_) => Err(tr!("plugins.lock.json ist kein gültiges JSON, bitte prüfen oder löschen", "plugins.lock.json is not valid JSON, please check or delete it")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Lock::new()),
        Err(e) => Err(tr!("plugins.lock.json nicht lesbar: {e}", "plugins.lock.json not readable: {e}")),
    }
}

/// Zur Anzeige und fuer Updates: bei Fehler leer.
pub(crate) fn read_lock(app: &AppHandle) -> Lock {
    try_read_lock(app).unwrap_or_default()
}

static LOCKING: Mutex<()> = Mutex::new(());

/// Eintrag setzen oder (None) entfernen; schreibt nur bei Aenderung, atomar ueber eine Temp-Datei.
pub(crate) fn lock_set(app: &AppHandle, id: &str, pin: Option<Pin>) -> Result<(), String> {
    let _g = guard(&LOCKING);
    let (f, before) = (lock_file(app)?, try_read_lock(app)?);
    let mut l = before.clone();
    match pin {
        Some(p) => l.insert(id.to_string(), p),
        None => l.remove(id),
    };
    if l == before {
        return Ok(());
    }
    let tmp = f.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&json!({ "version": 1, "plugins": l })).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    crate::files::rename_retry(&tmp, &f).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn app_plugin_pins(app: AppHandle) -> Result<Lock, String> {
    blocking(move || Ok(read_lock(&app))).await
}

// ---------- git ----------

/// Temp-Ordner der Installation mit dem Klon in `r/` und leerem Hook-Ordner; Drop raeumt auf.
struct Co {
    dir: PathBuf,
    local: bool,
}

impl Drop for Co {
    fn drop(&mut self) {
        let _ = crate::plugins::remove_retry(&self.dir);
    }
}

/// Zeitlimit in Sekunden; im Debug-Build ueberschreibbar (OCUI_GIT_TIMEOUT), damit ein haengender Server testbar ist.
fn limit(default: u64) -> Duration {
    let own = if cfg!(debug_assertions) { std::env::var("OCUI_GIT_TIMEOUT").ok().and_then(|v| v.parse().ok()) } else { None };
    Duration::from_secs(own.unwrap_or(default))
}

/// Grenze des Klonordners; im Debug-Build ueberschreibbar (OCUI_GIT_MAX_CLONE, Bytes), damit der Waechter ohne 300 MB testbar ist.
fn max_clone() -> u64 {
    let own = if cfg!(debug_assertions) { std::env::var("OCUI_GIT_MAX_CLONE").ok().and_then(|v| v.parse().ok()) } else { None };
    own.unwrap_or(MAX_CLONE)
}

/// Groesse eines Ordners. Dateien ueber fs::metadata(Pfad) (oeffnet ein Handle): die Groesse im Verzeichniseintrag, die
/// DirEntry::metadata unter Windows liefert, hinkt bei einer offenen, wachsenden Datei (tmp_obj/tmp_pack) weit hinterher.
fn dir_size(d: &Path) -> u64 {
    std::fs::read_dir(d)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| if e.file_type().is_ok_and(|t| t.is_dir()) { dir_size(&e.path()) } else { std::fs::metadata(e.path()).map_or(0, |m| m.len()) })
        .sum()
}

/// git mit Zeitlimit (danach wird der ganze Prozessbaum beendet) und optional Groessenwaechter fuer den Klonordner.
fn run(mut c: Command, secs: u64, watch: Option<&Path>) -> Result<String, String> {
    c.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = c.spawn().map_err(|e| tr!("git konnte nicht gestartet werden: {e}", "git could not be started: {e}"))?;
    let read = |mut r: Box<dyn Read + Send>| {
        std::thread::spawn(move || {
            let mut b = Vec::new();
            let _ = r.read_to_end(&mut b);
            b
        })
    };
    let (out, err) = (read(Box::new(child.stdout.take().unwrap())), read(Box::new(child.stderr.take().unwrap())));
    let (wait, start) = (limit(secs), Instant::now());
    let mut tick = 0u32;
    let status = loop {
        if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
            break s;
        }
        tick += 1;
        let abort = if start.elapsed() >= wait {
            Some(tr!("Zeitüberschreitung: git antwortet nicht (nach {} s abgebrochen)", "Timeout: git does not respond (cancelled after {} s)", wait.as_secs()))
        } else if tick.is_multiple_of(5) && watch.is_some_and(|d| dir_size(d) > max_clone()) {
            Some(tr!("Das Repository ist zu groß zum Klonen (über 300 MB)", "The repository is too large to clone (over 300 MB)"))
        } else {
            None
        };
        if let Some(msg) = abort {
            crate::kill_tree(child.id());
            let _ = child.wait();
            return Err(msg);
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let (out, err) = (out.join().unwrap_or_default(), err.join().unwrap_or_default());
    if status.success() {
        Ok(String::from_utf8_lossy(&out).into_owned())
    } else {
        Err(shown(String::from_utf8_lossy(&err).trim(), 400))
    }
}

impl Co {
    fn new(local: bool) -> Result<Co, String> {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        let dir = std::env::temp_dir().join(format!("ocui-plugin-{}-{t}", std::process::id()));
        std::fs::create_dir_all(&dir).map_err(|e| tr!("Ordner nicht anlegbar: {e}", "Cannot create folder: {e}"))?;
        Ok(Co { dir, local })
    }

    fn repo(&self) -> PathBuf {
        self.dir.join("r")
    }

    /// git ohne Prompts, Hooks, Submodule, Symlinks, Filter und Zeilenenden-Umwandlung; nur https, ssh und (bei lokalem Pfad) file.
    /// `net` (clone, ls-remote): mit Nutzer-Config und seinem GIT_SSH(_COMMAND); sonst ohne System- und Nutzer-Config.
    // Abwaegung: GIT_SSH_COMMAND bleibt bei net stehen, sonst ginge ssh mit eigenem Schluessel oder Proxy nicht. Es ist ein
    // Programm des Nutzers (seine Umgebung), nicht des Repos.
    fn cmd(&self, net: bool) -> Command {
        let mut c = crate::quiet("git");
        c.args(["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always"]);
        if self.local {
            c.args(["-c", "protocol.file.allow=always"]);
        }
        c.args(["-c", "core.symlinks=false", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false"]);
        c.args(["-c", "core.autocrlf=false", "-c", "core.longpaths=true"]);
        c.args(["-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"]);
        // Haengende Verbindung: unter 1 KB/s fuer 30 s bricht ab.
        c.args(["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=30"]);
        c.arg("-c").arg(format!("core.hooksPath={}", self.dir.join("hooks").display()));
        for k in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_ALLOW_PROTOCOL",
            "GIT_CONFIG_PARAMETERS",
            "GIT_CONFIG_COUNT",
            "GIT_EXEC_PATH",
            "GIT_COMMON_DIR",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_NAMESPACE",
        ] {
            c.env_remove(k);
        }
        if net {
            c.envs(crate::git::ssh_batch(None));
        } else {
            c.env_remove("GIT_SSH_COMMAND").env_remove("GIT_SSH").env("GIT_CONFIG_NOSYSTEM", "1").env("GIT_CONFIG_GLOBAL", NULL_DEV);
        }
        c.env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "never").env("LC_ALL", "C").stdin(Stdio::null());
        c
    }

    fn git(&self, args: &[&str]) -> Result<String, String> {
        let mut c = self.cmd(false);
        c.arg("-C").arg(self.repo()).args(args);
        run(c, T_LOCAL, None)
    }

    /// Commit zu einem Namen, falls es ihn gibt.
    fn rev(&self, name: &str) -> Option<String> {
        self.git(&["rev-parse", "--verify", "--quiet", &format!("{name}^{{commit}}")]).ok().map(|s| s.trim().to_string()).filter(|s| full_sha(s))
    }
}

/// Zeilen von `git ls-remote`: der Commit zum Ref (Branch vor Tag, bei Tags der gezeigte Commit), leer = HEAD.
fn pick_sha(git_ref: &str, out: &str) -> Option<String> {
    let find = |name: &str| out.lines().find_map(|l| l.split_once('\t').filter(|(s, n)| *n == name && full_sha(s)).map(|(s, _)| s.to_string()));
    if git_ref.is_empty() {
        return find("HEAD");
    }
    find(&format!("refs/heads/{git_ref}")).or_else(|| find(&format!("refs/tags/{git_ref}^{{}}"))).or_else(|| find(&format!("refs/tags/{git_ref}")))
}

fn ls_remote(url: &str, git_ref: &str) -> Result<String, String> {
    check_url(url)?;
    check_ref(git_ref)?;
    let co = Co::new(Path::new(url).is_absolute())?;
    let mut c = co.cmd(true);
    c.args(["ls-remote", "--"]).arg(url);
    if git_ref.is_empty() {
        c.arg("HEAD");
    } else {
        c.args([format!("refs/heads/{git_ref}"), format!("refs/tags/{git_ref}"), format!("refs/tags/{git_ref}^{{}}")]);
    }
    pick_sha(git_ref, &run(c, T_REMOTE, None)?).ok_or_else(|| tr!("Ref „{git_ref}“ nicht gefunden", "Ref “{git_ref}” not found"))
}

/// Prueft die Baumliste (`git ls-tree -r -l -z`): keine Symlinks, hoechstens MAX_FILES Dateien und MAX_BYTES, keine Pfade, die sich
/// nur in Gross-/Kleinschreibung unterscheiden (Windows legte sie ueber dieselbe Datei). Submodule zaehlen nicht.
fn check_tree(listing: &str) -> Result<(), String> {
    let (mut files, mut bytes) = (0usize, 0u64);
    // Kleingeschriebene Dateipfade und Ordner-Praefixe: derselbe Name als Datei und als Ordner kollidiert ebenfalls.
    let (mut paths, mut dirs) = (HashSet::new(), HashSet::new());
    for rec in listing.split('\0').filter(|r| !r.is_empty()) {
        let (meta, path) = rec.split_once('\t').unwrap_or((rec, ""));
        let f: Vec<&str> = meta.split_whitespace().collect();
        match f.as_slice() {
            ["120000", ..] => {
                let path = shown(path, 100);
                return Err(tr!("Das Repository enthält einen Symlink ({path}), das wird nicht installiert", "The repository contains a symlink ({path}), it will not be installed"));
            }
            [_, "blob", _, size] => {
                files += 1;
                bytes += size.parse::<u64>().unwrap_or(0);
                let low = path.to_lowercase();
                let parents: Vec<String> = low.match_indices('/').map(|(i, _)| low[..i].to_string()).collect();
                if !paths.insert(low.clone()) || dirs.contains(&low) || parents.iter().any(|p| paths.contains(p)) {
                    let path = shown(path, 100);
                    return Err(tr!(
                        "Das Repository enthält Pfade, die sich nur in Groß-/Kleinschreibung unterscheiden ({path})",
                        "The repository contains paths that differ only in letter case ({path})"
                    ));
                }
                dirs.extend(parents);
            }
            _ => {}
        }
    }
    if files > MAX_FILES {
        return Err(tr!("Das Repository enthält mehr als 5000 Dateien", "The repository contains more than 5000 files"));
    }
    if bytes > MAX_BYTES {
        return Err(tr!("Das Repository ist größer als 50 MB", "The repository is larger than 50 MB"));
    }
    Ok(())
}

/// Klonen (ohne Checkout), Ref (oder die angegebene SHA) zu einer vollen SHA aufloesen, Baum pruefen, erst dann auschecken.
/// Liefert auch den Ref, der in die Lockdatei kommt: der angegebene, wenn er den Commit enthaelt, sonst (SHA ohne Ref oder
/// SHA liegt nicht auf dem Ref) die volle SHA selbst, also gepinnt ohne Update-Hinweis.
fn fetch(url: &str, git_ref: &str, want: &str) -> Result<(Co, String, String), String> {
    check_url(url)?;
    check_ref(git_ref)?;
    let co = Co::new(Path::new(url).is_absolute())?;
    let mut c = co.cmd(true);
    c.args(["clone", "--no-checkout", "--no-recurse-submodules", "--no-local", "--quiet", "--"]).arg(url).arg(co.repo());
    run(c, T_CLONE, Some(&co.dir))?;
    let by_ref = |r: &str| co.rev(&format!("refs/remotes/origin/{r}")).or_else(|| co.rev(&format!("refs/tags/{r}")));
    let missing = || {
        let r = shown(if want.is_empty() { git_ref } else { want }, 80);
        tr!("Ref oder SHA „{r}“ nicht im Repository gefunden", "Ref or SHA “{r}” not found in the repository")
    };
    let (sha, kept) = if !want.is_empty() {
        let sha = co.rev(want).filter(|s| s.starts_with(want)).ok_or_else(missing)?;
        let on_ref = !git_ref.is_empty() && hex(git_ref).is_none() && by_ref(git_ref).is_some_and(|r| r == sha || co.git(&["merge-base", "--is-ancestor", &sha, &r]).is_ok());
        (sha.clone(), if on_ref { git_ref.to_string() } else { sha })
    } else if git_ref.is_empty() {
        (co.rev("refs/remotes/origin/HEAD").ok_or_else(missing)?, String::new())
    } else {
        let sha = by_ref(git_ref).or_else(|| hex(git_ref).and_then(|h| co.rev(&h))).ok_or_else(missing)?;
        let kept = if hex(git_ref).is_some() { sha.clone() } else { git_ref.to_string() };
        (sha, kept)
    };
    check_tree(&co.git(&["ls-tree", "-r", "-l", "-z", &sha])?)?;
    co.git(&["checkout", "--quiet", "--detach", &sha])?;
    Ok((co, sha, kept))
}

// ---------- Unicode-Scan ----------

/// Zeichen, die Quelltext anders aussehen lassen, als er ist: Richtungs-, unsichtbare und Fuell-Zeichen (Trojan Source,
/// unsichtbare Bezeichner, GlassWorm). Die Variation Selectors FE0E/FE0F gehoeren zu Emojis und gelten nur hinter einem
/// Nicht-ASCII-Zeichen als normal.
fn suspicious(c: char, prev: Option<char>) -> bool {
    if matches!(c, '\u{FE0E}' | '\u{FE0F}') {
        return prev.is_none_or(|p| p.is_ascii());
    }
    matches!(
        c,
        '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{200E}' | '\u{200F}' | '\u{061C}'
            | '\u{200B}'..='\u{200D}' | '\u{2060}'..='\u{2064}' | '\u{FEFF}' | '\u{00AD}' | '\u{180E}' | '\u{E0000}'..='\u{E007F}'
            | '\u{115F}' | '\u{1160}' | '\u{3164}' | '\u{FFA0}' | '\u{FE00}'..='\u{FE0D}' | '\u{E0100}'..='\u{E01EF}'
            | '\u{2028}' | '\u{2029}' | '\u{034F}' | '\u{17B4}' | '\u{17B5}' | '\u{FFF9}'..='\u{FFFB}'
    )
}

#[derive(Debug, PartialEq)]
pub(crate) struct Finding {
    file: String,
    line: usize,
    ch: char,
}

/// Ergebnis des Scans: Befunde und Zahl der Dateien, die zu gross zum Pruefen waren.
#[derive(Default)]
pub(crate) struct Scan {
    found: Vec<Finding>,
    skipped: usize,
}

/// Befunde eines Textes; ein BOM ganz am Dateianfang ist normal.
pub(crate) fn scan_text(file: &str, text: &str, out: &mut Vec<Finding>) {
    for (n, line) in text.split('\n').enumerate() {
        let mut prev = None;
        for (i, ch) in line.chars().enumerate() {
            if suspicious(ch, prev) && !(n == 0 && i == 0 && ch == '\u{FEFF}') && out.len() < MAX_FINDINGS {
                out.push(Finding { file: file.to_string(), line: n + 1, ch });
            }
            prev = Some(ch);
        }
    }
}

/// Bild oder Schrift mit NUL-Byte: Binaerdaten, dort sind die Zeichen Zufall. Alles andere wird ganz gelesen, auch mit NUL,
/// sonst liesse sich Code damit verstecken (`main` und importierte Module enden auf .js/.mjs).
fn binary_asset(p: &Path, b: &[u8]) -> bool {
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase();
    matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "ico" | "bmp" | "woff" | "woff2" | "ttf" | "otf") && b.contains(&0)
}

/// Alle Dateien unter `root` (ohne .git), bei `only` nur diese (relativ, mit /). Ungueltiges UTF-8 wird mit Ersatzzeichen gelesen
/// (sonst liesse sich der Scan mit einem einzigen ungueltigen Byte aushebeln); zu grosse Dateien zaehlen als nicht geprueft.
fn scan_dir(root: &Path, only: Option<&HashSet<String>>) -> Scan {
    fn walk(root: &Path, dir: &Path, only: Option<&HashSet<String>>, out: &mut Scan) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        let mut es: Vec<_> = rd.flatten().collect();
        es.sort_by_key(|e| e.file_name());
        for e in es {
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_symlink() || e.file_name().eq_ignore_ascii_case(".git") {
                continue;
            }
            let p = e.path();
            if ft.is_dir() {
                walk(root, &p, only, out);
            } else if ft.is_file() {
                let rel = p.strip_prefix(root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default();
                if only.is_some_and(|o| !o.contains(&rel)) {
                    continue;
                }
                if e.metadata().is_ok_and(|m| m.len() > MAX_SCAN) {
                    out.skipped += 1;
                } else if let Some(b) = std::fs::read(&p).ok().filter(|b| !binary_asset(&p, b)) {
                    scan_text(&rel, &String::from_utf8_lossy(&b), &mut out.found);
                }
            }
        }
    }
    let mut out = Scan::default();
    walk(root, root, only, &mut out);
    out
}

fn skipped_text(n: usize) -> String {
    if n == 1 {
        tr!("1 Datei über 2 MB nicht geprüft", "1 file over 2 MB not checked")
    } else {
        tr!("{n} Dateien über 2 MB nicht geprüft", "{n} files over 2 MB not checked")
    }
}

/// Befunde eines Ordners als Zeilen (Pruefen in plugin_dev.rs), maskiert.
pub(crate) fn unicode_findings(root: &Path) -> Vec<String> {
    let s = scan_dir(root, None);
    let line = |x: &Finding| {
        let (file, line, code) = (shown(&x.file, 80), x.line, format!("U+{:04X}", x.ch as u32));
        tr!("{file}:{line}: unsichtbares oder Richtungs-Zeichen {code}", "{file}:{line}: invisible or bidirectional character {code}")
    };
    let mut out: Vec<String> = s.found.iter().map(line).collect();
    if s.skipped > 0 {
        out.push(skipped_text(s.skipped));
    }
    out
}

/// Ergebnis fuer den Dialog; Dateinamen und Zeichen maskiert.
fn scan_report(s: &Scan) -> String {
    let (f, skipped) = (&s.found, s.skipped);
    let mut out = if f.is_empty() {
        tr!("Unicode-Prüfung: keine unsichtbaren oder Richtungs-Zeichen gefunden", "Unicode check: no invisible or bidirectional characters found")
    } else {
        let n = f.len();
        let mut o = if n == 1 {
            tr!(
                "⚠ WARNUNG Unicode: 1 Fundstelle mit unsichtbaren oder Richtungs-Zeichen (Code kann anders aussehen, als er ist):",
                "⚠ WARNING Unicode: 1 finding of invisible or bidirectional characters (code can look different from what it is):"
            )
        } else {
            tr!(
                "⚠ WARNUNG Unicode: {n} Fundstellen mit unsichtbaren oder Richtungs-Zeichen (Code kann anders aussehen, als er ist):",
                "⚠ WARNING Unicode: {n} findings of invisible or bidirectional characters (code can look different from what it is):"
            )
        };
        for x in f.iter().take(5) {
            o += &format!("\n• {}:{} U+{:04X}", shown(&x.file, 80), x.line, x.ch as u32);
        }
        if n > 5 {
            let rest = n - 5;
            o += &tr!("\n• … und {rest} weitere", "\n• … and {rest} more");
        }
        o
    };
    if skipped > 0 {
        out += &format!("\n⚠ {}", skipped_text(skipped));
    }
    out
}

// ---------- Aenderungen eines Updates ----------

/// `git diff --name-status -z`: (Status, Pfad).
fn parse_name_status(out: &str) -> Vec<(char, String)> {
    let mut t = out.split('\0').filter(|x| !x.is_empty());
    let mut v = Vec::new();
    while let (Some(s), Some(p)) = (t.next(), t.next()) {
        v.push((s.chars().next().unwrap_or('M'), p.to_string()));
    }
    v
}

/// Neue Rechte des Manifests gegenueber dem installierten: bekannte Berechtigungen (nur `process`), Werkzeuge fuer Claude und
/// eigener Code. Unbekannte Berechtigungen und viele Werkzeuge werden gezaehlt statt aufgelistet (der Dialog hat begrenzten Platz).
fn perm_changes(old: &Value, new: &Value) -> Vec<String> {
    let mut v = Vec::new();
    let mut unknown = 0;
    for (k, val) in new["permissions"].as_object().into_iter().flatten() {
        if val.is_null() || *val == json!(false) || old["permissions"][k] == *val {
            continue;
        }
        if k == "process" {
            v.push(tr!("Berechtigung process", "permission process"));
        } else {
            unknown += 1;
        }
    }
    if unknown > 0 {
        v.push(tr!("{unknown} unbekannte Berechtigungen", "{unknown} unknown permissions"));
    }
    let names = |m: &Value| m["contributes"]["mcpTools"].as_array().into_iter().flatten().filter_map(|t| t["name"].as_str().map(String::from)).collect::<HashSet<_>>();
    let have = names(old);
    let mut tools: Vec<String> = names(new).into_iter().filter(|n| !have.contains(n)).collect();
    tools.sort();
    let list: Vec<String> = tools.iter().take(5).map(|n| shown(n, 40)).collect();
    if !list.is_empty() {
        let (list, more) = (list.join(", "), tools.len().saturating_sub(5));
        let more = if more > 0 { format!(" (+{more})") } else { String::new() };
        v.push(tr!("Werkzeuge für Claude: {list}{more}", "tools for Claude: {list}{more}"));
    }
    if new["main"].is_string() && !old["main"].is_string() {
        v.push(tr!("eigener Code in der App", "own code in the app"));
    }
    v
}

struct Delta {
    commits: Option<usize>,
    titles: Vec<String>,
    files: Option<Vec<(char, String)>>,
}

fn delta(co: &Co, old: &str, new: &str) -> Delta {
    let range = format!("{old}..{new}");
    let known = co.rev(old).is_some();
    Delta {
        commits: known.then(|| co.git(&["rev-list", "--count", &range]).ok().and_then(|s| s.trim().parse().ok())).flatten(),
        titles: if known { co.git(&["log", "--format=%s", "-n", "4", &range]).map(|s| s.lines().map(String::from).collect()).unwrap_or_default() } else { vec![] },
        files: known.then(|| co.git(&["-c", "core.quotepath=off", "diff", "--name-status", "--no-renames", "-z", old, new]).ok().map(|s| parse_name_status(&s))).flatten(),
    }
}

/// Hauptteil (Version, Rechte, Zahlen, Unicode) und aufklappbarer Bereich (Commit-Titel, Dateien) des Update-Dialogs. Die Listen
/// sind kurz: die Frage soll sich auf einen Blick lesen lassen.
fn update_texts(old: &str, new: &str, perms: &[String], d: &Delta, scan: &str) -> (String, String) {
    const SHOW: usize = 3;
    let count = |c: char| d.files.as_ref().map_or(0, |f| f.iter().filter(|(s, _)| *s == c).count());
    let (added, deleted) = (count('A'), count('D'));
    let changed = d.files.as_ref().map_or(0, |f| f.len()) - added - deleted;
    let mut main = tr!("\n\nÄnderung: {old} → {new}", "\n\nChange: {old} → {new}");
    match d.commits {
        Some(n) => main += &tr!("\nCommits: {n}", "\nCommits: {n}"),
        None => main += &tr!("\nCommits: Verlauf nicht vergleichbar (alter Stand nicht mehr im Repository)", "\nCommits: history not comparable (old state no longer in the repository)"),
    }
    if d.files.is_some() {
        main += &tr!("\nDateien: {changed} geändert, {added} neu, {deleted} gelöscht", "\nFiles: {changed} changed, {added} new, {deleted} deleted");
    }
    if perms.is_empty() {
        main += &tr!("\nRechte: unverändert", "\nPermissions: unchanged");
    } else {
        main += &tr!("\n⚠ NEUE RECHTE: {}", "\n⚠ NEW PERMISSIONS: {}", perms.join("; "));
    }
    main += &format!("\n{scan}");
    let mut x = tr!("Commits (neueste zuerst):", "Commits (newest first):");
    for t in &d.titles {
        x += &format!("\n• {}", shown(t, 70));
    }
    if d.titles.is_empty() {
        x += &tr!("\n(keine)", "\n(none)");
    }
    if let Some(rest) = d.commits.and_then(|n| n.checked_sub(d.titles.len())).filter(|r| *r > 0) {
        x += &tr!("\n• … und {rest} weitere", "\n• … and {rest} more");
    }
    for (c, label) in [('M', tr!("Geändert", "Changed")), ('A', tr!("Neu", "New")), ('D', tr!("Gelöscht", "Deleted"))] {
        let list: Vec<&(char, String)> = d.files.iter().flatten().filter(|(s, _)| if c == 'M' { !matches!(*s, 'A' | 'D') } else { *s == c }).collect();
        if list.is_empty() {
            continue;
        }
        x += &format!("\n\n{label}:");
        for (_, p) in list.iter().take(SHOW) {
            x += &format!("\n• {}", shown(p, 80));
        }
        if list.len() > SHOW {
            let rest = list.len() - SHOW;
            x += &tr!("\n• … und {rest} weitere", "\n• … and {rest} more");
        }
    }
    (main, x)
}

// ---------- Commands ----------

fn source_of(url: &str) -> String {
    format!("git:{url}")
}

/// Aus Git installieren. `sha` (optional, 7–40 Hex) pinnt genau diesen Commit; sonst gilt der Ref (leer = Standardzweig).
/// Liefert die id, None bei Abbruch der Frage.
#[tauri::command]
pub async fn app_plugin_install_git(app: AppHandle, url: String, git_ref: String, sha: String) -> Result<Option<String>, String> {
    blocking(move || {
        let want = if sha.is_empty() { String::new() } else { hex(&sha).ok_or_else(|| tr!("Ungültige SHA", "Invalid SHA"))? };
        let (co, full, kept) = fetch(&url, &git_ref, &want)?;
        let found = scan_dir(&co.repo(), None);
        // Nur ein echter Ref (nicht die SHA selbst) steht zusaetzlich im Dialog.
        let r = if kept.is_empty() || kept == full { String::new() } else { format!(" ({})", shown(&kept, 60)) };
        let origin = Origin {
            source: Some(source_of(&url)),
            shown: Some(format!("{} @ {full}{r}", shown(&url, 300))),
            extra: format!("\n\n{}", scan_report(&found)),
            pin: Some(Pin { url, git_ref: kept, sha: full }),
            ..Origin::default()
        };
        install_dir(&app, &co.repo().to_string_lossy(), origin)
    })
    .await
}

/// Update eines Git-Plugins auf den aktuellen Stand seines Refs, mit Aenderungsuebersicht in der Frage.
#[tauri::command]
pub async fn app_plugin_update_git(app: AppHandle, id: String) -> Result<Option<String>, String> {
    if !valid_id(&id) {
        return Err(tr!("Ungültige id", "Invalid id"));
    }
    blocking(move || {
        let pin = try_read_lock(&app)?.remove(&id).ok_or_else(|| tr!("„{id}“ wurde nicht aus Git installiert", "“{id}” was not installed from Git"))?;
        if hex(&pin.git_ref).is_some() {
            return Err(tr!("Auf eine SHA gepinnt, es gibt kein Update", "Pinned to a SHA, there is no update"));
        }
        let (co, sha, _) = fetch(&pin.url, &pin.git_ref, "")?;
        if sha == pin.sha {
            return Err(tr!("Bereits aktuell", "Already up to date"));
        }
        let (text, new_id) = read_manifest(&co.repo())?;
        if new_id != id {
            return Err(tr!("Die neue Version hat eine andere id ({new_id}), das ist kein Update", "The new version has a different id ({new_id}), this is not an update"));
        }
        let new: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        let perms = perm_changes(&installed_manifest(&app, &id).unwrap_or(Value::Null), &new);
        let d = delta(&co, &pin.sha, &sha);
        // Geaendert und neu; ohne Vergleich (alter Stand fehlt) alles.
        let only: Option<HashSet<String>> = d.files.as_ref().map(|f| f.iter().filter(|(s, _)| *s != 'D').map(|(_, p)| p.clone()).collect());
        let (main, expanded) = update_texts(&pin.sha, &sha, &perms, &d, &scan_report(&scan_dir(&co.repo(), only.as_ref())));
        let origin = Origin {
            source: Some(source_of(&pin.url)),
            shown: Some(format!("{} @ {sha}", shown(&pin.url, 300))),
            extra: main,
            expanded: Some(expanded),
            update: true,
            dev: false,
            pin: Some(Pin { sha, ..pin }),
        };
        install_dir(&app, &co.repo().to_string_lossy(), origin)
    })
    .await
}

#[derive(Serialize)]
pub struct Upd {
    id: String,
    /// Neuer Commit auf dem Ref, falls er vom gepinnten abweicht.
    sha: Option<String>,
    error: Option<String>,
}

/// `git ls-remote` je Git-Plugin (auf eine SHA gepinnte entfallen). Installiert wird nie etwas.
// shortcut: nacheinander, je Plugin hoechstens 60 s; viele haengende Quellen dauern entsprechend. Bei Bedarf parallel.
#[tauri::command]
pub async fn app_plugin_updates(app: AppHandle) -> Result<Vec<Upd>, String> {
    blocking(move || {
        Ok(read_lock(&app)
            .into_iter()
            .filter(|(_, p)| hex(&p.git_ref).is_none())
            .map(|(id, p)| match ls_remote(&p.url, &p.git_ref) {
                Ok(s) => Upd { id, sha: (s != p.sha).then_some(s), error: None },
                Err(e) => Upd { id, sha: None, error: Some(e) },
            })
            .collect())
    })
    .await
}

// ---------- .atelier/plugins.json ----------

#[derive(Serialize, Debug, PartialEq)]
pub struct Rec {
    url: String,
    #[serde(rename = "ref")]
    git_ref: String,
    sha: String,
    /// Schon installiert (gleiche URL in der Lockdatei).
    installed: bool,
}

/// `{ "recommendations": [{ "url", "ref"?, "sha"? }] }`. Tolerant: Eintraege mit ungueltiger URL, ungueltigem Ref oder
/// ungueltiger SHA entfallen (eine kaputte Pinnung wird nie zu "ungepinnt"), Rest bleibt; hoechstens 20, ohne Doppelte.
/// Projekte duerfen nur https und ssh empfehlen, keine lokalen Pfade (`local`: nur Entwicklung und Tests). Die SHA muss
/// vollstaendig sein (40 Hex): eine Kurz-SHA waere im Dialog nicht eindeutig.
pub(crate) fn parse_recs(text: &str, local: bool) -> Vec<Rec> {
    let v: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    let mut out: Vec<Rec> = Vec::new();
    for e in v["recommendations"].as_array().into_iter().flatten() {
        let s = |k: &str| e[k].as_str().unwrap_or_default().to_string();
        let (url, git_ref, sha) = (s("url"), s("ref"), s("sha").to_ascii_lowercase());
        let url_ok = check_url(&url).is_ok() && (local || !Path::new(&url).is_absolute());
        if !url_ok || check_ref(&git_ref).is_err() || !(sha.is_empty() || full_sha(&sha)) {
            continue;
        }
        if out.len() < 20 && !out.iter().any(|r| r.url == url && r.git_ref == git_ref && r.sha == sha) {
            out.push(Rec { url, git_ref, sha, installed: false });
        }
    }
    out
}

/// Empfehlungen des Projekts; `installed` zeigt, was schon da ist (der Hinweis merkt sich die ganze Liste).
#[tauri::command]
pub async fn app_plugin_recs(app: AppHandle, repo: String) -> Result<Vec<Rec>, String> {
    blocking(move || {
        let Ok(f) = crate::files::within(&repo, ".atelier/plugins.json") else { return Ok(vec![]) };
        if std::fs::metadata(&f).is_ok_and(|m| m.len() > 64 * 1024) {
            return Ok(vec![]);
        }
        let Ok(text) = std::fs::read_to_string(f) else { return Ok(vec![]) };
        let lock = read_lock(&app);
        let local = cfg!(debug_assertions) && std::env::var_os("OCUI_DEV_LOCAL_RECS").is_some();
        let mut recs = parse_recs(&text, local);
        recs.iter_mut().for_each(|r| r.installed = lock.values().any(|p| p.url == r.url));
        Ok(recs)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    #[test]
    fn urls() {
        let local = if cfg!(windows) { r"C:\repos\x" } else { "/repos/x" };
        for ok in ["https://github.com/a/b.git", "ssh://git@host/a/b", "ssh://host:22/a", "git@github.com:a/b.git", "u.ser@host.example:a/b", local] {
            assert!(check_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "ext::sh -c touch% /tmp/x",
            "ext::sh",
            "fd::3",
            "-u./payload",
            "--upload-pack=x",
            "git://host/a",
            "http://host/a",
            "file:///tmp/x",
            "https://user:pw@host/a",
            "https://host",
            "https://-host/a",
            "ssh://-oProxyCommand=x/a",
            "ssh://git@-oProxyCommand=x/a",
            "-oProxyCommand=x@host:a",
            "git@-host:a",
            "relativ/pfad",
            "https://host/a b",
            "https://host/a\nb",
            "https://host/a\u{202E}b",
            r"\\server\share\x",
            "x@host:",
        ] {
            assert!(check_url(bad).is_err(), "{bad:?}");
        }
        assert!(check_url(&format!("https://h/{}", "a".repeat(500))).is_err());
    }

    #[test]
    fn refs() {
        for ok in ["", "main", "v1.2.3", "feature/x-1", "release_2+b", SHA] {
            assert!(check_ref(ok).is_ok(), "{ok}");
        }
        for bad in ["-x", "--upload-pack=x", "a b", "a^", "a~1", "a:b", "a..b", "a/", "/a", "HEAD", "a\nb", "a@{1}", &"x".repeat(201)] {
            assert!(check_ref(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn lockdatei() {
        let good = json!({ "version": 1, "plugins": {
            "a-b": { "url": "https://h/x.git", "ref": "main", "sha": SHA },
            "ohne-ref": { "url": "git@h:x/y", "sha": SHA },
            "Gross": { "url": "https://h/x.git", "sha": SHA },
            "kurz": { "url": "https://h/x.git", "sha": "abc1234" },
            "gross-sha": { "url": "https://h/x.git", "sha": SHA.to_uppercase() },
            "böse-url": { "url": "ext::sh -c x", "sha": SHA },
            "böser-ref": { "url": "https://h/x.git", "ref": "--x", "sha": SHA },
            "kein-obj": 3
        } });
        let l = parse_lock(&good.to_string());
        assert_eq!(l.keys().map(String::as_str).collect::<Vec<_>>(), ["a-b", "ohne-ref"]);
        assert_eq!(l["a-b"], Pin { url: "https://h/x.git".into(), git_ref: "main".into(), sha: SHA.into() });
        assert_eq!(l["ohne-ref"].git_ref, "");
        // Kaputtes und Fremdes ergibt eine leere Lockdatei, nie einen Fehler.
        for t in ["", "{", "[]", "null", r#"{"plugins":[]}"#, r#"{"plugins":3}"#] {
            assert!(parse_lock(t).is_empty(), "{t}");
        }
        // Rundreise: so schreibt lock_set.
        let text = serde_json::to_string_pretty(&json!({ "version": 1, "plugins": l })).unwrap();
        assert_eq!(parse_lock(&text), l);
    }

    #[test]
    fn unicode_scan() {
        let mut f = Vec::new();
        scan_text("a.js", "\u{FEFF}ok\nx\u{202E}y\n\u{200B}\n", &mut f);
        assert_eq!(f, vec![Finding { file: "a.js".into(), line: 2, ch: '\u{202E}' }, Finding { file: "a.js".into(), line: 3, ch: '\u{200B}' }]);
        // BOM nur am Dateianfang harmlos.
        let mut f = Vec::new();
        scan_text("b", "a\u{FEFF}b", &mut f);
        assert_eq!(f.len(), 1);
        for c in ['\u{202A}', '\u{202E}', '\u{2066}', '\u{2069}', '\u{200E}', '\u{200F}', '\u{061C}', '\u{200B}', '\u{200D}', '\u{2060}', '\u{2064}', '\u{00AD}', '\u{180E}', '\u{E0001}', '\u{E007F}', '\u{115F}', '\u{1160}', '\u{3164}', '\u{FFA0}', '\u{FE00}', '\u{FE0D}', '\u{E0100}', '\u{E01EF}', '\u{2028}', '\u{2029}', '\u{034F}', '\u{17B4}', '\u{17B5}', '\u{FFF9}', '\u{FFFB}', '\u{FE0F}'] {
            assert!(suspicious(c, None), "{c:?}");
        }
        for c in ['a', 'ä', ' ', '\t', '\n', '€', '日', '\u{2065}', '\u{E0080}', '\u{FFFC}', '\u{FE10}', '\u{E01F0}'] {
            assert!(!suspicious(c, None), "{c:?}");
        }
        let mut f = Vec::new();
        scan_text("c", "ordentlich ä€\n", &mut f);
        assert!(f.is_empty());
        assert!(scan_report(&Scan::default()).contains("keine"));
        // Emoji-Variationsselektor hinter Nicht-ASCII ist normal, hinter ASCII (versteckt) nicht.
        assert!(!suspicious('\u{FE0F}', Some('❤')) && suspicious('\u{FE0F}', Some('a')) && suspicious('\u{FE0F}', None) && suspicious('\u{FE0E}', Some('x')));
        let mut f = Vec::new();
        scan_text("e", "a\u{FE0F}b ❤\u{FE0F}", &mut f);
        assert_eq!(f.len(), 1);
        let mut f = Vec::new();
        scan_text("d", &"\u{200B}".repeat(300), &mut f);
        assert_eq!(f.len(), MAX_FINDINGS);
        let r = scan_report(&Scan { found: f, skipped: 3 });
        assert!(r.contains("und 195 weitere") && r.contains("3 Dateien"), "{r}");
    }

    #[test]
    fn unicode_scan_ordner() {
        let t = crate::test_util::Tmp::new("plugin-git-scan");
        std::fs::create_dir_all(t.join("sub/.git")).unwrap();
        std::fs::write(t.join("alt.js"), "x\u{202E}").unwrap();
        std::fs::write(t.join("sub/neu.js"), "\u{200B}").unwrap();
        std::fs::write(t.join("sub/.git/x"), "\u{200B}").unwrap();
        std::fs::write(t.join("bin.dat"), [0xff, 0xfe, 0xe2]).unwrap();
        std::fs::write(t.join("kaputt.js"), b"\xff\xfe x\xe2\x80\xaey").unwrap();
        std::fs::write(t.join("gross.js"), vec![b'a'; (MAX_SCAN + 1) as usize]).unwrap();
        // Nur Bild/Schrift mit NUL zaehlt als binaer.
        std::fs::write(t.join("logo.png"), "\0\u{061C}").unwrap();
        std::fs::write(t.join("nul.js"), "\0\u{202E}").unwrap();
        std::fs::write(t.join("text.png"), "\u{200B}").unwrap();
        let all = scan_dir(&t, None);
        // Ungueltiges UTF-8 entzieht eine Datei nicht dem Scan; zu grosse zaehlen als ungeprueft.
        assert_eq!(all.skipped, 1);
        let all = all.found;
        assert_eq!(all.iter().map(|f| f.file.as_str()).collect::<Vec<_>>(), ["alt.js", "kaputt.js", "nul.js", "sub/neu.js", "text.png"]);
        let only: HashSet<String> = ["sub/neu.js".to_string()].into();
        assert_eq!(scan_dir(&t, Some(&only)).found.len(), 1);
    }

    #[test]
    fn ls_remote_ausgabe() {
        let o = format!("{SHA}\trefs/heads/main\n{}\trefs/tags/v1\n{}\trefs/tags/v1^{{}}\n{}\tHEAD\n", "1".repeat(40), "2".repeat(40), "3".repeat(40));
        assert_eq!(pick_sha("main", &o).as_deref(), Some(SHA));
        // Annotierter Tag: der Commit dahinter, nicht das Tag-Objekt.
        assert_eq!(pick_sha("v1", &o), Some("2".repeat(40)));
        assert_eq!(pick_sha("", &o), Some("3".repeat(40)));
        assert_eq!(pick_sha("fehlt", &o), None);
        assert_eq!(pick_sha("", &format!("{SHA}\trefs/heads/main\n")), None);
    }

    #[test]
    fn baumliste() {
        let blob = |mode: &str, size: u64, p: &str| format!("{mode} blob {SHA} {size:>7}\t{p}\0");
        assert!(check_tree(&(blob("100644", 10, "a") + &blob("100755", 20, "d/b") + &format!("160000 commit {SHA}       -\tsub\0"))).is_ok());
        assert!(check_tree(&(blob("100644", 10, "a") + &blob("120000", 1, "evil\u{202E}"))).unwrap_err().contains("Symlink"));
        assert!(check_tree(&blob("100644", MAX_BYTES + 1, "gross")).is_err());
        assert!(check_tree(&blob("100644", MAX_BYTES, "grenze")).is_ok());
        let many = |n: usize| (0..n).map(|i| blob("100644", 1, &format!("f{i}"))).collect::<String>();
        assert!(check_tree(&many(MAX_FILES + 1)).unwrap_err().contains("5000"));
        assert!(check_tree(&many(MAX_FILES)).is_ok());
        // Nur in Gross-/Kleinschreibung verschiedene Pfade (Datei/Datei, Datei/Ordner) kollidieren unter Windows.
        assert!(check_tree(&(blob("100644", 1, "a.js") + &blob("100644", 1, "A.JS"))).is_err());
        assert!(check_tree(&(blob("100644", 1, "dir/x") + &blob("100644", 1, "DIR/y"))).is_ok());
        assert!(check_tree(&(blob("100644", 1, "a") + &blob("100644", 1, "A/b"))).is_err());
        assert!(check_tree(&(blob("100644", 1, "A/b") + &blob("100644", 1, "a"))).is_err());
        assert!(check_tree(&(blob("100644", 1, "a/b") + &blob("100644", 1, "a/c") + &blob("100644", 1, "ab"))).is_ok());
    }

    #[test]
    fn aenderungen() {
        assert_eq!(parse_name_status("M\0a.js\0A\0dir/b.js\0D\0c\0"), vec![('M', "a.js".into()), ('A', "dir/b.js".into()), ('D', "c".into())]);
        assert!(parse_name_status("").is_empty());
        let old = json!({ "permissions": { "process": false }, "contributes": { "mcpTools": [{ "name": "a" }] } });
        let new = json!({ "main": "m.js", "permissions": { "process": true, "x": false }, "contributes": { "mcpTools": [{ "name": "a" }, { "name": "b" }] } });
        let p = perm_changes(&old, &new);
        assert_eq!(p.len(), 3, "{p:?}");
        assert!(p[0].contains("process") && p[1].contains("b") && p[2].contains("Code"));
        assert!(perm_changes(&new, &new).is_empty());
        assert!(perm_changes(&new, &old).is_empty());
    }

    #[test]
    fn empfehlungen() {
        let t = json!({ "recommendations": [
            { "url": "https://h/a.git" },
            { "url": "https://h/a.git" },
            { "url": "https://h/b.git", "ref": "v1", "sha": SHA.to_uppercase() },
            { "url": "https://h/c.git", "sha": "kaputt" },
            { "url": "https://h/d.git", "sha": "0123456" },
            { "url": "/lokal/pfad" },
            { "url": "C:\\lokal" },
            { "url": "ext::sh -c x" },
            { "url": 3 },
            "text"
        ] })
        .to_string();
        let r = parse_recs(&t, false);
        assert_eq!(r.len(), 2);
        // Lokale Pfade nur mit Erlaubnis (Entwicklung); Kurz-SHA nie.
        assert_eq!(parse_recs(&json!({ "recommendations": [{ "url": if cfg!(windows) { r"C:\x" } else { "/x" } }] }).to_string(), true).len(), 1);
        assert!(parse_recs(&json!({ "recommendations": [{ "url": if cfg!(windows) { r"C:\x" } else { "/x" } }] }).to_string(), false).is_empty());
        assert_eq!((r[1].git_ref.as_str(), r[1].sha.as_str()), ("v1", SHA));
        for t in ["", "[]", "{", r#"{"recommendations":{}}"#] {
            assert!(parse_recs(t, false).is_empty(), "{t}");
        }
        let many = json!({ "recommendations": (0..30).map(|i| json!({ "url": format!("https://h/{i}.git") })).collect::<Vec<_>>() }).to_string();
        assert_eq!(parse_recs(&many, false).len(), 20);
    }
}
