//! Plugins (API v2, src/lib/plugins/atelier-editor.d.ts): Ordner `<app_data_dir>/plugins/<id>/` mit manifest.json, optional mit gebautem JS-Modul.
//! Rust listet, installiert (Ordner kopieren) und entfernt sie und liefert ihre Dateien ueber das Schema `plugin://<id>/<version>/<pfad>`.
//! Parsen und Pruefen der Manifest-Felder macht das Frontend (src/lib/plugins/manifest.ts); hier nur, was die Ablage sicher macht.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, RwLock};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::http::{header, HeaderValue, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_store::StoreExt;

use crate::files::{contained, rename_retry, within};
use crate::git::{blocking, device};
use crate::preview::{content_type, percent_decode, status};

const MAX_MANIFEST: u64 = 256 * 1024;
/// Obergrenzen beim Installieren: ein Plugin ist ein gebautes Modul mit ein paar Zusatzdateien, kein Repo.
const MAX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DEPTH: usize = 12;
const MAX_FILES: usize = 10_000;
/// Stempeldatei der Installation (Zeitstempel): geht in `rev` ein, damit auch ein geaenderter Chunk das Plugin neu laedt.
const STAMP: &str = ".installed";
/// Quellordner der Installation: ein Update aus einer anderen Quelle verwirft die Projektfreigaben.
const SOURCE: &str = ".source";
/// Neben plugins/: je id der Stand (`rev`), den die App selbst dorthin kopiert hat.
const APPROVED: &str = "plugins-approved.json";
/// Tausch und Vermerk in `place` sind fuer Leser eins: sonst bekaeme ein Neuladen dazwischen 403. Geschrieben wird APPROVED unter BUSY.
static SWAP: RwLock<()> = RwLock::new(());

fn swapped() -> std::sync::RwLockReadGuard<'static, ()> {
    SWAP.read().unwrap_or_else(|e| e.into_inner())
}

/// Vermerk einer id setzen oder (None) streichen. Aufrufer haelt BUSY.
fn record(base: &Path, id: &str, rev: Option<String>) -> Result<(), String> {
    let file = base.join(APPROVED);
    let mut seen: BTreeMap<String, String> = crate::plugin_proc::load(&file);
    match rev {
        Some(r) => seen.insert(id.into(), r),
        None => seen.remove(id),
    };
    crate::plugin_proc::save(&file, &seen)
}

/// Herkunft einer Installation ausser "Ordner": Git (3.4, plugin_git.rs). Leer = Ordner, der Pfad ist die Quelle.
#[derive(Default)]
pub(crate) struct Origin {
    /// Inhalt von `.source`; ein Wechsel setzt die Freigaben zurueck. Git: die URL, nicht der Commit.
    pub source: Option<String>,
    /// Quelle im Dialog (schon maskiert).
    pub shown: Option<String>,
    /// Zusatz am Ende des Dialogtexts (Warnungen, Aenderungen) und aufklappbarer Bereich.
    pub extra: String,
    pub expanded: Option<String>,
    pub update: bool,
    /// "Aus Ordner entwickeln" (plugin_dev.rs): node_modules bleibt draussen.
    pub dev: bool,
    /// Eintrag der Lockdatei; None entfernt einen alten (Ordner-Installation).
    pub pin: Option<crate::plugin_git::Pin>,
}
/// Herkunft (Origin) der App: nur sie darf Plugin-Module per import() laden (CORS). Windows (http/https), macOS/Linux; der Dev-Server nur im Debug-Build.
fn app_origin(o: &str) -> bool {
    ["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"].contains(&o) || (cfg!(debug_assertions) && o == "http://localhost:1420")
}

/// kebab-case, beginnt mit einem Buchstaben, hoechstens 16 Zeichen, kein Windows-Geraetename (wird Ordnername).
pub(crate) fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    (1..=16).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
        && !device(id)
}

fn severity(n: Option<u64>) -> &'static str {
    match n {
        Some(2) => "Warning",
        Some(3) => "Information",
        Some(4) => "Hint",
        _ => "Error",
    }
}

/// file-URI -> Pfad, damit unterschiedliche Kodierungen (c%3A, Leerzeichen) gleich vergleichen.
fn norm(uri: &str) -> Option<PathBuf> {
    let p = tauri::Url::parse(uri).ok()?.to_file_path().ok()?;
    // Windows: Server melden teils "c:/dev/x" statt "C:/Dev/x" — dieselbe Datei.
    Some(if cfg!(windows) { p.to_string_lossy().to_lowercase().into() } else { p })
}

/// Befunde der Plugins (ctx.editor.setDiagnostics) fuer getDiagnostics im IDE-Protokoll: (Projekt, Plugin, Datei-URI) -> LSP-Diagnostics.
#[derive(Default)]
pub struct PluginDiags(Mutex<HashMap<(PathBuf, String, String), Vec<Value>>>);

impl PluginDiags {
    /// Format wie getDiagnostics der VS-Code-Extension: [{uri, diagnostics:[{message, severity, range, source, code}]}] fuer das Projekt,
    /// optional nur eine Datei.
    pub fn diagnostics(&self, repo: &str, uri: Option<&str>) -> Vec<Value> {
        let Ok(root) = Path::new(repo).canonicalize() else { return vec![] };
        let want = uri.map(norm);
        let map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let mut by_uri: HashMap<&String, Vec<Value>> = HashMap::new();
        for ((r, _, u), list) in map.iter() {
            if *r != root || want.as_ref().is_some_and(|w| *w != norm(u)) {
                continue;
            }
            let items = by_uri.entry(u).or_default();
            for d in list {
                let mut d = d.clone();
                d["severity"] = severity(d["severity"].as_u64()).into();
                items.push(d);
            }
        }
        by_uri.into_iter().map(|(u, diagnostics)| json!({ "uri": u, "diagnostics": diagnostics })).collect()
    }
}

/// Befunde eines Plugins fuer eine Datei ersetzen (leere Liste loescht). Der Pfad wird wie bei den fs-Commands geprueft.
#[tauri::command]
pub async fn plugin_diagnostics(state: State<'_, PluginDiags>, repo: String, plugin: String, path: String, list: Vec<Value>) -> Result<(), String> {
    if !valid_id(&plugin) {
        return Err(tr!("Ungültige Plugin-ID", "Invalid plugin ID"));
    }
    // Dateisystem (canonicalize) nicht auf dem Hauptthread.
    let (root, uri) = blocking(move || {
        let root = Path::new(&repo).canonicalize().map_err(|e| e.to_string())?;
        let file = within(&repo, &path)?;
        let uri = tauri::Url::from_file_path(&file).map_err(|_| tr!("Ungültiger Pfad: {path}", "Invalid path: {path}"))?.to_string();
        Ok((root, uri))
    })
    .await?;
    let mut map = state.0.lock().unwrap_or_else(|e| e.into_inner());
    if list.is_empty() {
        map.remove(&(root, plugin, uri));
    } else {
        map.insert((root, plugin, uri), list);
    }
    Ok(())
}

/// Alle Befunde verwerfen (App-Start, Reload der Webview): die Plugins der neuen Sitzung setzen ihre neu.
#[tauri::command]
pub fn plugin_diagnostics_clear(state: State<PluginDiags>) {
    state.0.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

fn root<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("plugins"))
}

/// Ordner nur fuer ein Plugin (`ctx.plugin.dataDir`); faellt beim Entfernen weg.
pub(crate) fn data_dir(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("plugin-data").join(id))
}

/// Manifeste der mitgelieferten Erweiterungen (src/extensions/<id>), fest im Binary.
const BUNDLED: &[(&str, &str)] = &[
    ("extras", include_str!("../../src/extensions/extras/manifest.json")),
    ("jira", include_str!("../../src/extensions/jira/manifest.json")),
    ("lsp", include_str!("../../src/extensions/lsp/manifest.json")),
];

pub(crate) fn bundled(id: &str) -> Option<&'static str> {
    BUNDLED.iter().find(|(b, _)| *b == id).map(|(_, m)| *m)
}

/// Je mitgelieferter id der Stempel des fremden Ordners, der zuletzt abgeloest wurde (leer: keiner oder ohne Stempel).
const ADOPTED: &str = "plugins-bundled.json";
/// Hierhin wandern abgeloeste Ordner: `<id>-<ms>/plugin` und `/data`.
const REPLACED: &str = "plugins-replaced";

/// Eine frueher installierte Erweiterung kann die id einer inzwischen mitgelieferten tragen: diese erbt weder Freigaben, Schalter,
/// Einstellungen noch Daten. Laeuft vor dem ersten Fenster. Fehler stehen im Protokoll, der naechste Start versucht es wieder.
pub fn adopt_bundled(app: &AppHandle) {
    let Ok(base) = app.path().app_data_dir() else { return };
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let old = crate::extensions::ids(app);
    for (id, _) in BUNDLED {
        // Jira wird laenger mitgeliefert, als es Erweiterungen zum Installieren gibt: Freigaben, Schalter und Daten sind seine eigenen.
        let fresh = *id != "jira";
        // v1-Ordner (extensions/) haben nur Schalter und Einstellungen.
        let v1 = fresh && old.iter().any(|o| o == id);
        let r = adopt(&base, id, ms, fresh, v1, &|| forget_settings(app, id), &|| {
            crate::plugin_proc::forget(app, id);
            let (projects, denied) = crate::plugin_proc::projects(app, id);
            if !projects.is_empty() || !denied.is_empty() || !crate::plugin_mcp::granted_tools(app, id).is_empty() {
                return Err(tr!("Freigaben nicht gelöscht", "Permissions not deleted"));
            }
            // Eine kaputte Lockdatei gilt als leer, sie haelt den Rest nicht auf.
            if let Err(e) = crate::plugin_git::lock_set(app, id, None) {
                crate::plugin_proc::log(app, id, "lock-error", "", &e);
            }
            Ok(())
        });
        // Erst, wenn ein fremder Ordner unter der id beiseite ist: sonst gaelten die Server beim naechsten Start als dessen Daten.
        if *id == "lsp" && r.is_ok() {
            adopt_servers(&base);
        }
        match r {
            Ok(None) => {}
            Ok(Some(to)) => crate::plugin_proc::log(app, id, "replaced", "", &to.to_string_lossy()),
            Err(e) => crate::plugin_proc::log(app, id, "replace-error", "", &e),
        }
    }
}

/// Bis Schritt 6.8 lagen heruntergeladene Language-Server in `<app_data>/lsp`, jetzt im Datenordner der Erweiterung "lsp". Ein
/// Umbenennen (ganz oder gar nicht); was nicht geht, bleibt liegen und die Server werden neu geladen.
fn adopt_servers(base: &Path) {
    let old = base.join("lsp");
    let new = base.join("plugin-data").join("lsp");
    // Nur ein echter Ordner: eine Verknuepfung zeigte mit den Rechten der Erweiterung aus den App-Daten heraus.
    let folder = |p: &Path| p.symlink_metadata().is_ok_and(|m| m.is_dir());
    if !folder(&old) {
        return;
    }
    // Nur leer (spawn legt ihn an); ein befuelltes Ziel bleibt, wie es ist.
    if folder(&new) {
        let _ = std::fs::remove_dir(&new);
    }
    if new.symlink_metadata().is_ok() {
        return;
    }
    if let Err(e) = std::fs::create_dir_all(base.join("plugin-data")).and_then(|()| rename_retry(&old, &new)) {
        eprintln!("Language-Server nicht uebernommen: {e}");
    }
}

/// Schalter und globale Einstellungen einer id aus dem Speicher der Seite nehmen.
fn forget_settings(app: &AppHandle, id: &str) -> Result<(), String> {
    let store = app.store("settings.json").map_err(|e| e.to_string())?;
    let Some(mut v) = store.get("extensions") else { return Ok(()) };
    let mut had = false;
    for key in ["enabled", "settings"] {
        had |= v.get_mut(key).and_then(|m| m.as_object_mut()?.remove(id)).is_some();
    }
    if had {
        store.set("extensions", v);
        store.save().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Kern von adopt_bundled fuer eine id; liefert, wohin ein fremder Ordner gewandert ist. `fresh`: Rechte und Daten sind fremd, solange der
/// Ordner nicht schon abgeloest wurde. Der Ordner wandert zuletzt: bricht es vorher ab, faengt der naechste Start von vorn an; bleibt nur er
/// liegen, ist der Rest vermerkt und gehoert ab dann der mitgelieferten.
fn adopt(base: &Path, id: &str, ms: u128, fresh: bool, v1: bool, settings: &dyn Fn() -> Result<(), String>, grants: &dyn Fn() -> Result<(), String>) -> Result<Option<PathBuf>, String> {
    // Auch eine Verknuepfung ohne Ziel zaehlt; umbenannt wird immer sie selbst.
    let there = |p: &Path| p.symlink_metadata().is_ok();
    let (dir, data, f) = (base.join("plugins").join(id), base.join("plugin-data").join(id), base.join(ADOPTED));
    let mut seen: BTreeMap<String, String> = crate::plugin_proc::load(&f);
    let known = seen.get(id).cloned();
    let stamp = there(&dir).then(|| std::fs::read_to_string(dir.join(STAMP)).unwrap_or_default());
    let foreign = fresh && stamp.as_ref().is_some_and(|s| known.as_ref().is_none_or(|k| !s.is_empty() && k != s));
    let aside = base.join(REPLACED).join(format!("{id}-{ms}"));
    let go = |from: &Path, name: &str| {
        std::fs::create_dir_all(&aside).and_then(|()| rename_retry(from, aside.join(name))).map_err(|e| {
            // Nur wenn leer.
            let _ = std::fs::remove_dir(&aside);
            format!("{}: {e}", from.display())
        })
    };
    if foreign {
        grants()?;
    }
    if foreign || (v1 && known.is_none()) {
        settings()?;
    }
    if foreign && there(&data) {
        go(&data, "data")?;
    }
    if foreign || known.is_none() {
        seen.insert(id.into(), stamp.clone().unwrap_or_default());
        std::fs::create_dir_all(base).map_err(|e| e.to_string())?;
        crate::plugin_proc::save(&f, &seen)?;
    }
    if stamp.is_none() {
        return Ok(None);
    }
    go(&dir, "plugin")?;
    Ok(Some(aside))
}

/// Schalter der Seite (settings.json, "extensions"): installierte sind nur mit ausdruecklichem `true` an. Keine Grenze (die
/// Seite schreibt ihn), nur kein Start fuer Ausgeschaltetes.
pub(crate) fn switched_on(app: &AppHandle, id: &str) -> bool {
    app.store("settings.json").ok().and_then(|s| s.get("extensions")).is_some_and(|v| v["enabled"][id] == true)
}

/// Manifest eines mitgelieferten oder installierten Plugins (id schon geprueft), fuer Rechte, die Rust nicht aus JS glauben darf.
/// Mitgeliefertes geht vor: ein gleichnamiger Ordner in plugins/ hat nie Einfluss.
pub(crate) fn installed_manifest<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<Value, String> {
    let text = match bundled(id) {
        Some(m) => m.to_string(),
        None => {
            let (dir, _swap) = (root(app)?.join(id), swapped());
            // Auch hier: Programme und Werkzeuge gibt es nur fuer das, was die App selbst installiert hat.
            if !approved(&dir) {
                return Err(tr!("Erweiterung „{id}“ ist nicht installiert", "Extension “{id}” is not installed"));
            }
            read_manifest(&dir)?.0
        }
    };
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

static SEMVER: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$").unwrap());
pub(crate) static TOOL: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^[a-z0-9_]{1,16}$").unwrap());

/// Ein Eintrag aus `contributes.languageServers`: Befehl und Argumente liest Rust nur von hier, nie aus der Seite.
#[derive(Debug)]
pub(crate) struct Server {
    pub id: String,
    pub title: String,
    pub command: String,
    pub args: Vec<String>,
    /// initializationOptions und settings als JSON (leer ohne beide): steht in der Frage und gehoert zur Freigabe.
    pub extra: String,
}

static SERVER_ID: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^[a-z][a-z0-9-]{0,31}$").unwrap());
/// Nur ein Name: kein Pfad, kein Laufwerk, keine Leerzeichen.
static SERVER_COMMAND: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9._+-]{0,63}$").unwrap());

/// Wie manifest.ts (languageServers): dieselben Grenzen, sonst zeigte die Frage nicht alles.
pub(crate) fn servers(m: &Value) -> Result<Vec<Server>, String> {
    let list = &m["contributes"]["languageServers"];
    // v1 kennt das Feld nicht (manifest.ts ignoriert es dort).
    if list.is_null() || m["manifestVersion"] != 2 {
        return Ok(Vec::new());
    }
    let bad = |field: &str| tr!("contributes.languageServers: {field} ist ungültig", "contributes.languageServers: {field} is invalid");
    let list = list.as_array().filter(|l| l.len() <= 8).ok_or_else(|| bad("list"))?;
    let utf16 = |s: &str| s.encode_utf16().count();
    let text = |v: &Value, max: usize| v.as_str().filter(|s| !s.is_empty() && utf16(s) <= max && !s.chars().any(crate::plugin_proc::hidden)).map(String::from);
    fn clean(v: &Value) -> bool {
        let ok = |s: &str| !s.chars().any(crate::plugin_proc::hidden);
        match v {
            Value::String(s) => ok(s),
            Value::Array(a) => a.iter().all(clean),
            Value::Object(o) => o.iter().all(|(k, v)| ok(k) && clean(v)),
            _ => true,
        }
    }
    let mut out: Vec<Server> = Vec::new();
    for o in list {
        if !o.is_object() {
            return Err(bad("list"));
        }
        let id = o["id"].as_str().filter(|s| SERVER_ID.is_match(s) && out.iter().all(|x| x.id != *s)).ok_or_else(|| bad("id"))?.to_string();
        let title = text(&o["title"], 40).ok_or_else(|| bad("title"))?;
        let languages = o["languages"].as_array().filter(|l| (1..=20).contains(&l.len()) && l.iter().all(|v| v.as_str().is_some_and(|s| SERVER_ID.is_match(s))));
        languages.ok_or_else(|| bad("languages"))?;
        let command = o["command"].as_str().filter(|s| SERVER_COMMAND.is_match(s)).ok_or_else(|| bad("command"))?.to_string();
        let args = match &o["args"] {
            Value::Null => Vec::new(),
            v => v
                .as_array()
                .filter(|a| a.len() <= 16)
                // Ohne Anfuehrungszeichen ist die angezeigte Befehlszeile eindeutig.
                .and_then(|a| a.iter().map(|v| text(v, 200).filter(|s| !s.contains('"'))).collect::<Option<Vec<_>>>())
                .ok_or_else(|| bad("args"))?,
        };
        if utf16(&command) + args.iter().map(|a| utf16(a)).sum::<usize>() > 1000 {
            return Err(bad("args"));
        }
        let mut extra = serde_json::Map::new();
        for key in ["initializationOptions", "settings"] {
            let v = &o[key];
            if v.is_null() {
                continue;
            }
            if !v.is_object() || utf16(&v.to_string()) > 2000 || !clean(v) {
                return Err(bad(key));
            }
            extra.insert(key.into(), v.clone());
        }
        if !o["hint"].is_null() && text(&o["hint"], 300).is_none() {
            return Err(bad("hint"));
        }
        let extra = if extra.is_empty() { String::new() } else { Value::Object(extra).to_string() };
        out.push(Server { id, title, command, args, extra });
    }
    Ok(out)
}

/// Felder, die die Sicherheitsfrage zeigt, wie manifest.ts begrenzen: Zeilenumbrueche oder Ueberlaenge taeuschten sonst einen
/// anderen Dialogtext vor. Gilt fuer Installation und Freigabefrage (das Manifest auf der Platte koennte inzwischen anders sein).
pub(crate) fn check_manifest(m: &Value) -> Result<(), String> {
    let name = m["name"].as_str().unwrap_or_default();
    if name.is_empty() || name.encode_utf16().count() > 32 || name.chars().any(crate::plugin_proc::hidden) {
        return Err(tr!("name muss ein Text mit höchstens 32 Zeichen ohne Steuerzeichen sein", "name must be text of at most 32 characters without control characters"));
    }
    let version = m["version"].as_str().unwrap_or_default();
    if version.len() > 64 || !SEMVER.is_match(version) {
        return Err(tr!("version muss eine Version wie 1.0.0 sein (höchstens 64 Zeichen)", "version must be a version like 1.0.0 (at most 64 characters)"));
    }
    let tools = &m["contributes"]["mcpTools"];
    if !tools.is_null() && !tools.as_array().is_some_and(|l| l.iter().all(|t| t["name"].as_str().is_some_and(|n| TOOL.is_match(n)))) {
        return Err(tr!("contributes.mcpTools: name nur a–z, 0–9 und _, höchstens 16 Zeichen", "contributes.mcpTools: name only a-z, 0-9 and _, at most 16 characters"));
    }
    servers(m).map(|_| ())
}

/// Ohne eigenen Code, Programme und Werkzeuge: Installieren braucht keine Frage.
fn declarative(m: &Value) -> bool {
    let tools = &m["contributes"]["mcpTools"];
    let none = |v: &Value| v.is_null() || v.as_array().is_some_and(|l| l.is_empty());
    !m["main"].is_string() && m["permissions"]["process"] != true && none(tools) && servers(m).is_ok_and(|s| s.is_empty())
}

/// Vergleich fuer "andere Quelle": bei VSIX zaehlt die Extension, nicht ihre Version.
fn origin_of(source: &str) -> &str {
    if source.starts_with("vsix:") { source.split('@').next().unwrap_or(source) } else { source }
}

/// Text der Installationsfrage: Name, ID, Version (bisherige), Quelle (schon maskiert) und die angeforderten Rechte. Manifest schon geprueft.
fn install_text(m: &Value, id: &str, src: &str, old: Option<&str>, moved: bool, update: bool, dev: bool) -> String {
    let verb = if dev { tr!("aus diesem Ordner entwickeln", "Develop") } else if update { tr!("aktualisieren", "Update") } else { tr!("installieren", "Install") };
    let s = |k: &str| m[k].as_str().unwrap_or("?").to_string();
    let (name, version) = (s("name"), s("version"));
    let yes_no = |b: bool| if b { tr!("ja", "yes") } else { tr!("nein", "no") };
    let code = yes_no(m["main"].is_string());
    let servers = servers(m).unwrap_or_default();
    let mut process = if m["permissions"]["process"] == true || !servers.is_empty() { tr!("ja (fragt zusätzlich je Projekt)", "yes (asks again per project)") } else { yes_no(false) };
    for s in servers.iter().take(3) {
        let line = crate::plugin_proc::cmdline(&s.command, &s.args);
        // Gekuerzt: sonst schieben lange Befehle Warnungen und Aenderungen unter dem Text aus dem Bild; die Frage je Projekt zeigt alles.
        let line = tr!("Language-Server „{}“: {line}", "Language server “{}”: {line}", s.title);
        process += &format!("\n   {}", crate::plugin_proc::shown(&line, 120));
    }
    // Wie bei den Werkzeugen: der Rest wird gezaehlt, jede Frage je Projekt zeigt ihren Befehl.
    if servers.len() > 3 {
        let n = servers.len() - 3;
        process += &tr!("\n   (+{n} weitere Language-Server)", "\n   (+{n} more language servers)");
    }
    let tools: Vec<&str> = m["contributes"]["mcpTools"].as_array().into_iter().flatten().filter_map(|t| t["name"].as_str()).collect();
    // Wie viele es auch sind: der Dialog hat begrenzten Platz (Update-Dialog mit Aenderungsliste).
    let more = tools.len().saturating_sub(5);
    let tools = if tools.is_empty() {
        tr!("keine", "none")
    } else if more > 0 {
        format!("{} (+{more})", tools[..5].join(", "))
    } else {
        tools.join(", ")
    };
    // Die bisherige Version kommt von der Platte und ist ungeprueft (von Hand geaendert): maskiert und gekuerzt.
    let update = old.map(|o| crate::plugin_proc::shown(o, 64)).map(|o| tr!(" (ersetzt {o})", " (replaces {o})")).unwrap_or_default();
    // Lange Pfade kuerzt der Dialog in der Mitte; der Quellwechsel muss trotzdem auffallen.
    let moved = if moved { tr!(" (andere Quelle als bisher, Freigaben für Programme und Werkzeuge werden zurückgesetzt)", " (different source than before, program and tool permissions are reset)") } else { String::new() };
    tr!(
        "Erweiterung „{name}“ {verb}?\n\nID: {id}\nVersion: {version}{update}\nQuelle: {src}{moved}\n\n\
         Rechte:\n• Eigener Code in der App: {code}\n• Programme starten: {process}\n• Werkzeuge für Claude: {tools}\n\n\
         Eine Erweiterung mit eigenem Code hat volle Rechte in der App, sie kann z. B. Dateien schreiben und in Claudes Terminal tippen. \
         Nur aus vertrauenswürdiger Quelle installieren.",
        "{verb} extension “{name}”?\n\nID: {id}\nVersion: {version}{update}\nSource: {src}{moved}\n\n\
         Permissions:\n• Own code in the app: {code}\n• Start programs: {process}\n• Tools for Claude: {tools}\n\n\
         An extension with its own code has full rights in the app, e.g. it can write files and type into Claude's terminal. \
         Only install from a trusted source."
    )
}

#[derive(Serialize, Debug)]
pub struct PluginFile {
    /// Ordner des Plugins.
    dir: String,
    /// Ordnername = `id` im Manifest.
    id: String,
    text: Option<String>,
    error: Option<String>,
    /// Ordnername ist eine gueltige id: nur dann kann die App den Ordner entfernen.
    removable: bool,
    /// Aendert sich mit Manifest oder Hauptdatei; haengt als Cache-Brecher an der URL.
    rev: String,
    data_dir: String,
}

/// Manifest lesen und auf Groesse, UTF-8 und JSON pruefen; liefert Text und `id`.
pub(crate) fn read_manifest(dir: &Path) -> Result<(String, String), String> {
    let f = dir.join("manifest.json");
    let len = std::fs::metadata(&f).map_err(|e| tr!("Manifest nicht lesbar: {e}", "Manifest not readable: {e}"))?.len();
    if len > MAX_MANIFEST {
        return Err(tr!("Manifest ist größer als 256 KiB", "Manifest is larger than 256 KiB"));
    }
    let bytes = std::fs::read(&f).map_err(|e| tr!("Manifest nicht lesbar: {e}", "Manifest not readable: {e}"))?;
    let text = String::from_utf8(bytes).map_err(|_| tr!("Manifest ist kein UTF-8", "Manifest is not UTF-8"))?;
    let json = serde_json::from_str::<serde_json::Value>(&text)
        .map_err(|e| tr!("Manifest ist kein gültiges JSON (Zeile {}, Spalte {})", "Manifest is not valid JSON (line {}, column {})", e.line(), e.column()))?;
    let id = json.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    if !valid_id(&id) {
        return Err(tr!(
            "id muss mit einem Buchstaben beginnen, darf nur a–z, 0–9 und - enthalten und höchstens 16 Zeichen lang sein",
            "id must start with a letter, contain only a-z, 0-9 and -, and be at most 16 characters"
        ));
    }
    Ok((text, id))
}

/// FNV-1a ueber Manifest, Laenge und Aenderungszeit der Hauptdatei.
fn rev(dir: &Path, manifest: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    let mut feed = |b: &[u8]| b.iter().for_each(|x| h = (h ^ *x as u64).wrapping_mul(0x100000001b3));
    feed(manifest.as_bytes());
    feed(&std::fs::read(dir.join(STAMP)).unwrap_or_default());
    let main = serde_json::from_str::<serde_json::Value>(manifest).ok().and_then(|j| j.get("main")?.as_str().map(String::from));
    if let Some(m) = main.and_then(|m| std::fs::metadata(contained(&dir.to_string_lossy(), &m).ok()?).ok()) {
        feed(&m.len().to_le_bytes());
        feed(&m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis()).to_le_bytes());
    }
    format!("{:08x}", h as u32)
}

/// Von Hand kopiert oder ersetzt: nur, was auch ohne Installationsfrage installiert wuerde, darf dann laufen.
fn approved(dir: &Path) -> bool {
    let Ok((text, id)) = read_manifest(dir) else { return false };
    if serde_json::from_str::<Value>(&text).is_ok_and(|m| declarative(&m)) {
        return true;
    }
    let Some(base) = dir.parent().and_then(Path::parent) else { return false };
    crate::plugin_proc::load::<BTreeMap<String, String>>(&base.join(APPROVED)).get(&id) == Some(&rev(dir, &text))
}

fn scan(app: &AppHandle, dir: &Path) -> Vec<PluginFile> {
    let _swap = swapped();
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    let mut dirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir() && p.join("manifest.json").is_file()).collect();
    // Staging und Sicherung der Installation (.install-*, .old-*) sind keine Plugins.
    dirs.retain(|p| !p.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.')));
    dirs.sort();
    dirs.into_iter()
        .map(|d| {
            let name = d.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let removable = valid_id(&name);
            let r = if removable {
                read_manifest(&d).and_then(|(text, id)| {
                    if id == name { Ok(text) } else { Err(tr!("Ordnername und id im Manifest unterscheiden sich", "Folder name and manifest id differ")) }
                })
                .and_then(|text| {
                    // Mitgelieferte id: die Seite meldet "ID schon vergeben", geladen wird der Ordner nie.
                    if bundled(&name).is_some() || approved(&d) {
                        Ok(text)
                    } else {
                        Err(tr!(
                            "Nicht über die App installiert, läuft deshalb nicht. Ordner an einen anderen Ort verschieben und „Aus Ordner installieren“ wählen.",
                            "Not installed through the app, so it does not run. Move the folder somewhere else and choose “Install from folder”."
                        ))
                    }
                })
            } else {
                Err(tr!("Ungültiger Ordnername, die App kann ihn nicht entfernen. Ordner von Hand löschen.", "Invalid folder name, the app cannot remove it. Delete the folder by hand."))
            };
            let (text, error) = match r {
                Ok(t) => (Some(t), None),
                Err(e) => (None, Some(e)),
            };
            let rev = text.as_deref().map(|t| rev(&d, t)).unwrap_or_default();
            let data_dir = data_dir(app, &name).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
            PluginFile { dir: d.to_string_lossy().into_owned(), id: name, text, error, removable, rev, data_dir }
        })
        .collect()
}

#[tauri::command]
pub async fn app_plugins_list(app: AppHandle) -> Result<Vec<PluginFile>, String> {
    let d = root(&app)?;
    blocking(move || Ok(scan(&app, &d))).await
}

pub(crate) type Visit<'a> = dyn FnMut(&Path, Option<&std::fs::Metadata>) -> Result<(), String> + 'a;

/// Besucht Ordner (Metadaten None) und Dateien unter `src` mit relativem Pfad, sortiert, ohne Symlinks/Junctions und ohne `.git`
/// (bei `skip_modules` auch ohne node_modules); begrenzt Tiefe, Anzahl und Gesamtgroesse.
pub(crate) fn walk(src: &Path, skip_modules: bool, f: &mut Visit) -> Result<(), String> {
    fn go(src: &Path, rel: &Path, depth: usize, skip: bool, left: &mut (u64, usize), f: &mut Visit) -> Result<(), String> {
        let mut entries: Vec<_> = std::fs::read_dir(src.join(rel)).map_err(|e| e.to_string())?.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            // DirEntry::file_type folgt keinem Symlink.
            let Ok(ft) = e.file_type() else { continue };
            let name = e.file_name();
            if ft.is_symlink() || name.eq_ignore_ascii_case(".git") || (skip && name.eq_ignore_ascii_case("node_modules")) {
                continue;
            }
            let rel = rel.join(&name);
            if ft.is_dir() {
                if depth >= MAX_DEPTH {
                    return Err(tr!("Ordner ist zu tief verschachtelt", "Folder is nested too deeply"));
                }
                f(&rel, None)?;
                go(src, &rel, depth + 1, skip, left, f)?;
            } else if ft.is_file() {
                left.1 = left.1.checked_sub(1).ok_or_else(|| tr!("Ordner enthält mehr als 10000 Dateien", "Folder contains more than 10000 files"))?;
                let meta = e.metadata().map_err(|e| e.to_string())?;
                left.0 = left.0.checked_sub(meta.len()).ok_or_else(|| tr!("Ordner ist größer als 64 MiB", "Folder is larger than 64 MiB"))?;
                f(&rel, Some(&meta))?;
            }
        }
        Ok(())
    }
    go(src, Path::new(""), 0, skip_modules, &mut (MAX_BYTES, MAX_FILES), f)
}

/// Plugin aus einem Ordner installieren (oder aktualisieren): prueft das Manifest, fragt nach, kopiert nach `plugins/<id>/`.
/// Liefert die id, None bei Abbruch. Die Frage stellt der Command selbst: auch ein direkter invoke kommt nicht daran vorbei.
#[tauri::command]
pub async fn app_plugin_install(app: AppHandle, src: String) -> Result<Option<String>, String> {
    blocking(move || install_dir(&app, &src, Origin::default())).await
}

/// Eine Installation zur Zeit: zwei offene Fragen teilten sich sonst den Staging-Ordner (und der User sieht zwei Dialoge uebereinander).
pub(crate) static BUSY: Mutex<()> = Mutex::new(());

/// Kern der Installation (blockiert, nie auf dem Haupt-Thread): Ordner `src` pruefen, fragen, kopieren.
pub(crate) fn install_dir(app: &AppHandle, src: &str, origin: Origin) -> Result<Option<String>, String> {
    let _one = BUSY.lock().unwrap_or_else(|e| e.into_inner());
    install_held(app, src, origin)
}

/// Wie install_dir; der Aufrufer haelt BUSY (plugin_dev.rs legt die Verbindung an, solange niemand dazwischenkommt).
pub(crate) fn install_held(app: &AppHandle, src: &str, origin: Origin) -> Result<Option<String>, String> {
    let (root, data) = (root(app)?, app.path().app_data_dir().map_err(|e| e.to_string())?.join("plugin-data"));
    {
        let src = Path::new(src).canonicalize().map_err(|e| tr!("Ordner nicht gefunden: {e}", "Folder not found: {e}"))?;
        let (text, id) = read_manifest(&src)?;
        // Alle Wege (Ordner, Git, VSIX, Entwickeln) laufen hier durch.
        if bundled(&id).is_some() {
            return Err(tr!("ID „{id}“ gehört zu einer mitgelieferten Erweiterung", "ID “{id}” belongs to a built-in extension"));
        }
        std::fs::create_dir_all(&root).map_err(|e| tr!("Ordner nicht anlegbar: {e}", "Cannot create folder: {e}"))?;
        let dst = root.join(&id);
        // Quelle im Erweiterungsordner oder dieser in der Quelle: Kopieren in sich selbst.
        let rootc = root.canonicalize().unwrap_or(root.clone());
        if src.starts_with(&rootc) || rootc.starts_with(&src) {
            return Err(tr!("Quelle und Erweiterungsordner dürfen sich nicht überschneiden", "Source and extension folder must not overlap"));
        }
        let m: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        check_manifest(&m)?;
        if src.to_string_lossy().chars().any(crate::plugin_proc::hidden) {
            return Err(tr!("Quellpfad enthält Steuerzeichen", "Source path contains control characters"));
        }
        let old = installed_manifest(app, &id).ok().and_then(|o| o["version"].as_str().map(String::from));
        let source = origin.source.clone().unwrap_or_else(|| crate::plugin_proc::plain(src.clone()).to_string_lossy().into_owned());
        // Update aus anderer Quelle: erteilte Projektfreigaben galten dem bisherigen Code.
        let before = std::fs::read_to_string(dst.join(SOURCE));
        // Ohne .source (Erstinstallation, Ordner von Hand angelegt oder geloescht) gibt es keine geerbten Freigaben.
        let fresh = before.is_err();
        let moved = before.ok().filter(|s| origin_of(s) != origin_of(&source));
        let shown_src = origin.shown.clone().unwrap_or_else(|| crate::plugin_proc::shown(&crate::plugin_proc::plain(src.clone()).display().to_string(), 500));
        let ask = install_text(&m, &id, &shown_src, old.as_deref(), moved.is_some(), origin.update, origin.dev) + &origin.extra;
        let detail = format!("{} {} ({})", m["name"].as_str().unwrap_or(&id), m["version"].as_str().unwrap_or("?"), shown_src);
        let (title, yes) = if origin.dev { (tr!("Aus Ordner entwickeln?", "Develop from folder?"), tr!("Entwickeln", "Develop")) } else if origin.update { (tr!("Erweiterung aktualisieren?", "Update extension?"), tr!("Aktualisieren", "Update")) } else { (tr!("Erweiterung installieren?", "Install extension?"), tr!("Installieren", "Install")) };
        // Rein deklarativ und nichts Bisheriges, das Code hatte oder von woanders kam: nichts zu fragen. Updates, Entwicklung und
        // Befunde (origin.extra) fragen immer.
        let silent = declarative(&m)
            && !origin.update
            && !origin.dev
            && origin.extra.is_empty()
            && (!dst.exists() || (!fresh && moved.is_none() && installed_manifest(app, &id).is_ok_and(|o| declarative(&o))));
        if !silent && !crate::ask::ask(app, crate::ask::Question { title, text: ask, expanded: origin.expanded.clone(), full: None, yes, no: tr!("Abbrechen", "Cancel") })? {
            crate::plugin_proc::log(app, &id, "install-cancel", "", &detail);
            return Ok(None);
        }
        place(app, &src, &id, &text, &source, origin.dev)?;
        // Von woanders (oder neu) installiert: eine Entwicklungs-Verbindung gilt nicht mehr.
        crate::plugin_dev::unlink(&id);
        std::fs::create_dir_all(data.join(&id)).map_err(|e| tr!("Ordner nicht anlegbar: {e}", "Cannot create folder: {e}"))?;
        crate::plugin_proc::log(app, &id, "install", "", &detail);
        // Freigaben und Ablehnungen bleiben bei Updates aus derselben Quelle.
        if moved.is_some() || fresh {
            crate::plugin_proc::forget(app, &id);
        }
        if let Some(before) = moved {
            crate::plugin_proc::log(app, &id, "grants-reset", "", &tr!("andere Quelle, vorher {before}", "other source, before {before}"));
        }
        // Das Plugin ist installiert; scheitert nur der Lockeintrag, steht das im Protokoll statt als Fehler (ein Retry installierte nicht neu).
        if let Err(e) = crate::plugin_git::lock_set(app, &id, origin.pin.clone()) {
            crate::plugin_proc::log(app, &id, "lock-error", "", &e);
        }
        Ok(Some(id))
    }
}

/// `src` nach `plugins/<id>/` kopieren (Staging, dann atomar tauschen). `text`: das gepruefte Manifest. Aufrufer haelt BUSY.
pub(crate) fn place(app: &AppHandle, src: &Path, id: &str, text: &str, source: &str, skip_modules: bool) -> Result<(), String> {
    let root = root(app)?;
    let (dst, stage, old) = (root.join(id), root.join(format!(".install-{id}")), root.join(format!(".old-{id}")));
    let _ = std::fs::remove_dir_all(&stage);
    let mkdir = |d: &Path| std::fs::create_dir_all(d).map_err(|e| tr!("Ordner nicht anlegbar: {e}", "Cannot create folder: {e}"));
    let staged = mkdir(&stage)
        .and_then(|()| walk(src, skip_modules, &mut |rel, meta| match meta {
            None => mkdir(&stage.join(rel)),
            Some(_) => std::fs::copy(src.join(rel), stage.join(rel)).map(|_| ()).map_err(|e| e.to_string()),
        }))
        .and_then(|()| {
            // Kopiert wird, was jetzt dort liegt: das Manifest muss noch das gezeigte sein (sonst nach der Frage ausgetauscht).
            if read_manifest(&stage).ok().is_none_or(|(t, _)| t != text) {
                return Err(tr!("Manifest hat sich während der Frage geändert, Installation abgebrochen", "Manifest changed during the question, installation cancelled"));
            }
            let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
            std::fs::write(stage.join(STAMP), ms.to_string()).map_err(|e| e.to_string())?;
            std::fs::write(stage.join(SOURCE), source).map_err(|e| e.to_string())
        });
    if let Err(e) = staged {
        let _ = std::fs::remove_dir_all(&stage);
        return Err(e);
    }
    // Atomar austauschen: altes Plugin beiseite, neues an die Stelle; scheitert das, kommt das alte zurueck.
    let _ = std::fs::remove_dir_all(&old);
    let had = dst.exists();
    if had {
        // Laufende Programme der Erweiterung koennen Dateien im Ordner offen halten.
        app.state::<crate::plugin_proc::Procs>().kill_plugin(id);
    }
    let _swap = SWAP.write().unwrap_or_else(|e| e.into_inner());
    if had {
        if let Err(e) = rename_retry(&dst, &old) {
            let _ = std::fs::remove_dir_all(&stage);
            return Err(e.to_string());
        }
    }
    if let Err(e) = rename_retry(&stage, &dst) {
        let _ = std::fs::remove_dir_all(&stage);
        // Das alte Plugin zurueck; gelingt auch das nicht, nennt die Meldung die Sicherung, sonst verschwaende es still.
        if had && rename_retry(&old, &dst).is_err() {
            let old = old.display();
            return Err(tr!("{e}. Das bisherige Plugin liegt noch unter {old}", "{e}. The previous plugin is still at {old}"));
        }
        return Err(e.to_string());
    }
    let _ = std::fs::remove_dir_all(&old);
    // Einziger Weg nach plugins/ (Installieren, Git, VSIX, Entwickeln): hier gilt der Stand als bestaetigt.
    record(&app.path().app_data_dir().map_err(|e| e.to_string())?, id, Some(rev(&dst, text)))
}

/// Ordner loeschen; unter Windows halten eben beendete Programme (Job schliesst asynchron) und Virenscanner Dateien kurz offen.
pub(crate) fn remove_retry(d: &Path) -> Result<(), String> {
    for _ in 0..20 {
        match std::fs::remove_dir_all(d) {
            Err(_) if d.exists() => std::thread::sleep(std::time::Duration::from_millis(100)),
            _ => return Ok(()),
        }
    }
    std::fs::remove_dir_all(d).or_else(|e| if d.exists() { Err(e.to_string()) } else { Ok(()) })
}

#[tauri::command]
pub async fn app_plugin_remove(app: AppHandle, id: String) -> Result<(), String> {
    if !valid_id(&id) {
        return Err(tr!("Ungültige id", "Invalid id"));
    }
    let (dir, data) = (root(&app)?.join(&id), data_dir(&app, &id)?);
    blocking(move || {
        // Erst BUSY: eine noch offene Entwickeln-Frage legt ihre Verbindung vorher an, ein laufendes Uebernehmen endet.
        let _one = BUSY.lock().unwrap_or_else(|e| e.into_inner());
        crate::plugin_dev::unlink(&id);
        // Bei der id einer mitgelieferten gehoert nur der Ordner in plugins/ dem Entfernten: Programme, Freigaben und
        // Daten sind die der mitgelieferten.
        let own = bundled(&id).is_none();
        if own {
            // Laufende Programme beenden, Freigaben vergessen: eine spaetere Neuinstallation fragt wieder.
            app.state::<crate::plugin_proc::Procs>().kill_plugin(&id);
            crate::plugin_proc::forget(&app, &id);
        }
        crate::plugin_proc::log(&app, &id, "remove", "", "");
        // Zuerst: ein spaeter von Hand zurueckkopierter Ordner gilt nicht mehr als bestaetigt.
        record(&app.path().app_data_dir().map_err(|e| e.to_string())?, &id, None)?;
        remove_retry(&dir)?;
        if own {
            remove_retry(&data)?;
        }
        // Erst nach dem Loeschen: scheitert es, bleibt der Pin stehen und die Liste zeigt das Plugin weiter mit seiner Quelle.
        crate::plugin_git::lock_set(&app, &id, None)?;
        Ok(())
    })
    .await
}

/// Angaben fuer die Details in den Einstellungen.
#[derive(Serialize)]
pub struct Info {
    /// Inhalt von `.source`: Ordner oder `git:<url>`.
    source: String,
    /// Projekte, in denen sie Programme starten darf.
    projects: Vec<String>,
    /// Projekte, in denen der User das abgelehnt hat.
    denied: Vec<String>,
    /// Fuer Claude freigegebene (lesende) Werkzeuge.
    tools: Vec<String>,
    log: bool,
}

fn log_file(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err(tr!("Ungültige id", "Invalid id"));
    }
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("plugin-logs").join(format!("{id}.log")))
}

#[tauri::command]
pub async fn app_plugin_info(app: AppHandle, id: String) -> Result<Info, String> {
    blocking(move || {
        let log = log_file(&app, &id)?.is_file();
        let source = std::fs::read_to_string(root(&app)?.join(&id).join(SOURCE)).unwrap_or_default();
        let (projects, denied) = crate::plugin_proc::projects(&app, &id);
        Ok(Info { source: crate::plugin_proc::shown(&source, 1000), projects, denied, tools: crate::plugin_mcp::granted_tools(&app, &id), log })
    })
    .await
}

/// Freigaben eines Plugins zuruecknehmen und seine Programme beenden. Ohne Rueckfrage: es werden nur Rechte entzogen.
#[tauri::command]
pub async fn app_plugin_grants_reset(app: AppHandle, id: String) -> Result<(), String> {
    if !valid_id(&id) {
        return Err(tr!("Ungültige id", "Invalid id"));
    }
    blocking(move || {
        // Erst beenden: das nimmt auch offene Freigabefragen zurueck, die sonst nach forget noch eintruegen.
        app.state::<crate::plugin_proc::Procs>().kill_plugin(&id);
        crate::plugin_proc::forget(&app, &id);
        crate::plugin_proc::log(&app, &id, "grants-reset", "", "");
        Ok(())
    })
    .await
}

/// Protokoll mit dem Standardprogramm oeffnen (die Ablage ist fuer den Editor gesperrt).
#[tauri::command]
pub async fn app_plugin_log_open(app: AppHandle, id: String) -> Result<(), String> {
    blocking(move || {
        let f = log_file(&app, &id)?;
        if !f.is_file() {
            return Err(tr!("Noch kein Protokoll", "No log yet"));
        }
        crate::open_system(&f).map_err(|e| e.to_string())
    })
    .await
}

/// URL-Pfad `/<id>/<version>/<pfad>` -> Datei in `plugins/<id>/`. Die Version ist nur Cache-Brecher und wird ignoriert.
/// Der Pfad laeuft durch denselben Waechter wie der Editor (kein `..`, kein `.git`, kein Symlink nach draussen).
fn resolve(root: &Path, url_path: &str) -> Result<PathBuf, StatusCode> {
    let mut parts = url_path.trim_start_matches('/').splitn(3, '/');
    let (Some(id), Some(version), Some(rest)) = (parts.next(), parts.next(), parts.next()) else {
        return Err(StatusCode::BAD_REQUEST);
    };
    let (Some(id), Some(rest)) = (percent_decode(id), percent_decode(rest)) else {
        return Err(StatusCode::BAD_REQUEST);
    };
    if !valid_id(&id) || version.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let dir = root.join(&id);
    let rest = rest.trim_end_matches('/');
    if rest.is_empty() || !dir.is_dir() {
        return Err(StatusCode::NOT_FOUND);
    }
    let file = contained(&dir.to_string_lossy(), rest).map_err(|_| StatusCode::FORBIDDEN)?;
    if file.is_file() { Ok(file) } else { Err(StatusCode::NOT_FOUND) }
}

fn respond(root: &Path, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return status(StatusCode::METHOD_NOT_ALLOWED);
    }
    let file = match resolve(root, req.uri().path()) {
        Ok(f) => f,
        Err(code) => return status(code),
    };
    let Ok(body) = std::fs::read(&file) else {
        return status(StatusCode::NOT_FOUND);
    };
    let mut res = Response::new(if req.method() == Method::HEAD { Vec::new() } else { body });
    let head = res.headers_mut();
    head.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type(&file)));
    head.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    // Unter Windows ist das Schema http://plugin.localhost, also ein fremder Origin: ohne CORS scheitert import().
    head.insert(header::VARY, HeaderValue::from_static("Origin"));
    if let Some(origin) = req.headers().get(header::ORIGIN).filter(|o| o.to_str().is_ok_and(app_origin)) {
        head.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    }
    res
}

/// Handler fuer `register_asynchronous_uri_scheme_protocol("plugin", ...)`; liest auf einem Worker-Thread.
pub fn serve(app: &AppHandle, req: Request<Vec<u8>>, responder: tauri::UriSchemeResponder) {
    // Abgesicherter Modus: kein Code und keine Datei einer Erweiterung.
    if crate::safemode::on() {
        return responder.respond(status(StatusCode::FORBIDDEN));
    }
    let Ok(root) = root(app) else { return responder.respond(status(StatusCode::INTERNAL_SERVER_ERROR)) };
    tauri::async_runtime::spawn_blocking(move || {
        let _swap = swapped();
        // Auch hier: der Ordner kann seit dem Einlesen der Liste ersetzt worden sein.
        let id = req.uri().path().trim_start_matches('/').split('/').next().and_then(percent_decode);
        let ok = id.filter(|i| valid_id(i)).is_some_and(|i| approved(&root.join(i)));
        responder.respond(if ok { respond(&root, &req) } else { status(StatusCode::FORBIDDEN) })
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mitgelieferte_vollstaendig() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/extensions");
        let mut folders: Vec<String> = std::fs::read_dir(dir).unwrap().flatten().filter(|e| e.path().join("manifest.json").is_file()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        folders.sort();
        assert_eq!(folders, BUNDLED.iter().map(|(id, _)| id.to_string()).collect::<Vec<_>>());
        for (id, text) in BUNDLED {
            let m: Value = serde_json::from_str(text).unwrap();
            assert_eq!(m["id"], *id);
            check_manifest(&m).unwrap();
        }
    }

    #[test]
    fn manifest_fuer_dialog_geprueft() {
        let ok = json!({ "name": "Bildansicht ä", "version": "1.2.3-beta.1+b5", "contributes": { "mcpTools": [{ "name": "probe_2" }] } });
        assert!(check_manifest(&ok).is_ok());
        assert!(check_manifest(&json!({ "name": "x".repeat(32), "version": "0.0.1" })).is_ok());
        let bad = [
            json!({ "name": "Name\n\nRechte: keine", "version": "1.0.0" }),
            json!({ "name": "ab\u{202E}cd", "version": "1.0.0" }),
            json!({ "name": "x".repeat(33), "version": "1.0.0" }),
            json!({ "name": "", "version": "1.0.0" }),
            json!({ "version": "1.0.0" }),
            json!({ "name": "a", "version": format!("1.0.0-{}", "x".repeat(10_000)) }),
            json!({ "name": "a", "version": "1.0.0\nID: fremd" }),
            json!({ "name": "a", "version": "1.0" }),
            json!({ "name": "a", "version": "1.0.0", "contributes": { "mcpTools": [{ "name": "Gross" }] } }),
            json!({ "name": "a", "version": "1.0.0", "contributes": { "mcpTools": [{ "name": "a\nb" }] } }),
            json!({ "name": "a", "version": "1.0.0", "contributes": { "mcpTools": "probe" } }),
        ];
        for m in bad {
            assert!(check_manifest(&m).is_err(), "{m}");
        }
    }

    #[test]
    fn von_hand_kopiertes_laeuft_nicht() {
        let t = crate::test_util::Tmp::new("plugins-approved");
        let dir = t.join("plugins").join("a");
        std::fs::create_dir_all(&dir).unwrap();
        let write = |m: &str| std::fs::write(dir.join("manifest.json"), m).unwrap();
        write(r#"{"id":"a"}"#);
        assert!(approved(&dir), "ohne Code braucht es keine Frage");
        let code = r#"{"id":"a","main":"m.js"}"#;
        write(code);
        std::fs::write(dir.join("m.js"), "1").unwrap();
        // Auch mit mitkopierten Stempeldateien.
        std::fs::write(dir.join(STAMP), "1").unwrap();
        std::fs::write(dir.join(SOURCE), "x").unwrap();
        assert!(!approved(&dir));
        record(&t, "b", Some("x".into())).unwrap();
        record(&t, "a", Some(rev(&dir, code))).unwrap();
        assert!(approved(&dir));
        record(&t, "a", None).unwrap();
        assert!(!approved(&dir), "entfernt");
        assert_eq!(crate::plugin_proc::load::<BTreeMap<String, String>>(&t.join(APPROVED)).len(), 1);
        record(&t, "a", Some(rev(&dir, code))).unwrap();
        std::fs::write(dir.join("m.js"), "anderer Code").unwrap();
        assert!(!approved(&dir), "ueberschrieben");
    }

    #[test]
    fn nur_deklarativ_ohne_frage() {
        assert!(declarative(&json!({ "contributes": { "languages": [] } })));
        assert!(declarative(&json!({ "permissions": { "process": false }, "contributes": { "mcpTools": [] } })));
        for m in [json!({ "main": "a.js" }), json!({ "permissions": { "process": true } }), json!({ "contributes": { "mcpTools": [{}] } }), json!({ "contributes": { "mcpTools": "x" } })] {
            assert!(!declarative(&m), "{m}");
        }
        assert_eq!(origin_of("vsix:a.b@1.0.0"), origin_of("vsix:a.b@2.0.0"));
        assert_ne!(origin_of("vsix:a.b@1.0.0"), origin_of("vsix:c.b@1.0.0"));
        assert_eq!(origin_of("git:ssh://a@host"), "git:ssh://a@host");
    }

    #[test]
    fn fremder_ordner_mit_mitgelieferter_id() {
        use std::cell::Cell;
        let t = crate::test_util::Tmp::new("plugins-adopt");
        let (dir, data) = (t.join("plugins").join("lsp"), t.join("plugin-data").join("lsp"));
        let (sets, grants, fail) = (Cell::new(0), Cell::new(0), Cell::new(false));
        let run = |ms, v1| {
            let g = || if fail.get() { Err("x".to_string()) } else { grants.set(grants.get() + 1); Ok(()) };
            adopt(&t, "lsp", ms, true, v1, &|| { sets.set(sets.get() + 1); Ok(()) }, &g)
        };
        let put = |stamp: &str| {
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::create_dir_all(&data).unwrap();
            std::fs::write(dir.join(STAMP), stamp).unwrap();
            std::fs::write(data.join("x"), stamp).unwrap();
        };
        // Scheitern die Freigaben, bleibt alles liegen und der naechste Start holt es nach.
        put("1");
        fail.set(true);
        assert!(run(1, false).is_err());
        assert!(dir.is_dir() && data.is_dir());
        fail.set(false);
        let to = run(2, false).unwrap().unwrap();
        assert!(!dir.exists() && !data.exists() && to.join("plugin").join(STAMP).is_file() && to.join("data/x").is_file());
        assert_eq!((grants.get(), sets.get()), (1, 1));
        // Ohne fremden Ordner, auch neben einem v1-Ordner: nichts mehr anfassen.
        std::fs::create_dir_all(&data).unwrap();
        assert_eq!(run(3, true), Ok(None));
        // Derselbe Ordner wieder da (liess sich nicht verschieben) oder von Hand angelegt: nur er wandert.
        for stamp in ["1", ""] {
            put(stamp);
            assert!(run(if stamp.is_empty() { 4 } else { 5 }, false).unwrap().is_some());
            assert!(!dir.exists() && data.is_dir());
        }
        assert_eq!((grants.get(), sets.get()), (1, 1));
        // Von einer aelteren App-Version neu installiert: wieder fremd.
        put("2");
        assert!(run(6, false).unwrap().is_some());
        assert!(!data.exists());
        assert_eq!((grants.get(), sets.get()), (2, 2));
        // Verknuepfungen: sie selbst wandern, das Ziel bleibt.
        let target = t.join("ziel");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join(STAMP), "3").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &dir).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).args([&dir, &target]).output().unwrap().status.success());
        let to = run(7, false).unwrap().unwrap();
        assert!(!dir.exists() && target.join(STAMP).is_file());
        assert!(to.join("plugin").read_link().is_ok());
        // Nur ein v1-Ordner beim ersten Start: Schalter und Einstellungen weg, Freigaben bleiben.
        std::fs::remove_file(t.join(ADOPTED)).unwrap();
        assert_eq!(run(8, true), Ok(None));
        assert_eq!((grants.get(), sets.get()), (3, 4));
        // Schon immer mitgeliefert: nur der Ordner wandert.
        put("4");
        assert!(adopt(&t, "lsp", 9, false, false, &|| panic!(), &|| panic!()).unwrap().is_some());
        assert!(!dir.exists() && data.is_dir());
    }

    #[test]
    fn server_ordner_uebernehmen() {
        let t = crate::test_util::Tmp::new("plugins-servers");
        let (old, new) = (t.join("lsp"), t.join("plugin-data").join("lsp"));
        let put = |d: &Path, s: &str| {
            std::fs::create_dir_all(d).unwrap();
            std::fs::write(d.join("x"), s).unwrap();
        };
        adopt_servers(&t);
        assert!(!new.exists());
        // Leeres Ziel weicht.
        std::fs::create_dir_all(&new).unwrap();
        put(&old, "alt");
        adopt_servers(&t);
        assert!(!old.exists() && std::fs::read_to_string(new.join("x")).unwrap() == "alt");
        // Befuelltes Ziel bleibt, der alte Ordner auch.
        put(&old, "zweit");
        adopt_servers(&t);
        assert!(old.join("x").is_file() && std::fs::read_to_string(new.join("x")).unwrap() == "alt");
        // Eine Verknuepfung wandert nicht.
        std::fs::remove_dir_all(&old).unwrap();
        std::fs::remove_dir_all(&new).unwrap();
        let out = t.join("draussen");
        put(&out, "fremd");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&out, &old).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).args([&old, &out]).output().unwrap().status.success());
        adopt_servers(&t);
        assert!(!new.exists() && old.join("x").is_file());
    }

    #[test]
    fn language_server_regeln() {
        let m = |s: Value| json!({ "manifestVersion": 2, "contributes": { "languageServers": [s] } });
        let ok = json!({ "id": "a", "title": "A", "languages": ["foo"], "command": "nixd", "args": ["--x=a b"], "settings": { "k": 1 }, "hint": "h" });
        let s = servers(&m(ok.clone())).unwrap();
        assert_eq!((s[0].command.as_str(), s[0].extra.as_str()), ("nixd", r#"{"settings":{"k":1}}"#));
        assert!(!declarative(&m(ok.clone())));
        for (k, v) in [
            ("id", json!("a:b")),
            ("title", json!("a\u{202E}b")),
            ("languages", json!([])),
            ("languages", json!(["C#"])),
            ("command", json!("./x")),
            ("command", json!("C:\\x.exe")),
            ("command", json!("a b")),
            ("args", json!(["\n"])),
            ("args", json!(["\"x\""])),
            ("args", json!(vec!["x".repeat(200); 6])),
            ("settings", json!({ "k": "\u{200B}" })),
            ("initializationOptions", json!([1])),
            ("hint", json!("x".repeat(301))),
        ] {
            let mut bad = ok.clone();
            bad[k] = v.clone();
            assert!(servers(&m(bad)).is_err(), "{k}={v}");
        }
        assert!(servers(&json!({ "manifestVersion": 2, "contributes": { "languageServers": [ok.clone(), ok] } })).is_err(), "doppelte id");
        assert!(servers(&json!({ "manifestVersion": 1, "contributes": { "languageServers": [1] } })).unwrap().is_empty());
    }

    #[test]
    fn befunde_im_vs_code_format() {
        let t = crate::test_util::Tmp::new("plugins-diags");
        let root = t.canonicalize().unwrap();
        let file = tauri::Url::from_file_path(root.join("a b.rs")).unwrap().to_string();
        let list = [Some(1), Some(2), Some(3), Some(4), None].map(|s| json!({ "message": "m", "severity": s, "code": 2304 })).to_vec();
        let state = PluginDiags::default();
        state.0.lock().unwrap().insert((root.clone(), "lsp".into(), file.clone()), list);
        let repo = root.to_string_lossy();
        let all = state.diagnostics(&repo, None);
        let sev: Vec<_> = all[0]["diagnostics"].as_array().unwrap().iter().map(|d| d["severity"].clone()).collect();
        assert_eq!(sev, ["Error", "Warning", "Information", "Hint", "Error"]);
        assert_eq!(all[0]["diagnostics"][0]["code"], 2304);
        // Andere Kodierung derselben Datei, fremde Datei, fremdes Projekt.
        assert_eq!(state.diagnostics(&repo, Some(&file.replace("a%20b", "a b"))).len(), 1);
        assert!(state.diagnostics(&repo, Some(&file.replace("a%20b", "x"))).is_empty());
        assert!(state.diagnostics(&std::env::temp_dir().to_string_lossy(), None).is_empty());
    }

    fn tmp(name: &str) -> crate::test_util::Tmp {
        let dir = crate::test_util::Tmp::new(&format!("plugins-{name}"));
        std::fs::create_dir_all(dir.join("hello/sub dir/.git")).unwrap();
        std::fs::write(dir.join("hello/main.js"), "export {}").unwrap();
        std::fs::write(dir.join("hello/sub dir/ä.wasm"), "x").unwrap();
        std::fs::write(dir.join("hello/sub dir/.git/config"), "x").unwrap();
        std::fs::create_dir_all(dir.join("other")).unwrap();
        std::fs::write(dir.join("other/main.js"), "geheim").unwrap();
        dir
    }

    #[test]
    fn id_regel() {
        for ok in ["a", "hello", "my-plugin-2", "abcdefghijklmnop"] {
            assert!(valid_id(ok), "{ok}");
        }
        for bad in ["", "Hello", "1abc", "-a", "a_b", "a b", "a.b", "abcdefghijklmnopq", "ä", "con", "nul", "com1", "a/b", ".."] {
            assert!(!valid_id(bad), "{bad}");
        }
    }

    #[test]
    fn nur_eigener_ordner() {
        let root = tmp("resolve");
        let at = |p: &str| resolve(&root, p);
        assert_eq!(at("/hello/1.0.0-abc/main.js").unwrap(), root.join("hello/main.js"));
        // Version beliebig, aber vorhanden; Segmente sind kodiert.
        assert_eq!(at("/hello/x/sub%20dir/%C3%A4.wasm").unwrap(), root.join("hello/sub dir/ä.wasm"));
        assert_eq!(at("/hello/x/fehlt.js"), Err(StatusCode::NOT_FOUND));
        assert_eq!(at("/hello/x/sub%20dir"), Err(StatusCode::NOT_FOUND));
        assert_eq!(at("/gibtsnicht/x/main.js"), Err(StatusCode::NOT_FOUND));
        assert_eq!(at("/hello/x/"), Err(StatusCode::NOT_FOUND));
        for bad in ["/hello", "/hello/x", "/hello//main.js", "//x/main.js", "/Hello/x/main.js", "/..%2Fother/x/main.js", "/a%2Fb/x/main.js", "/hello/x/%zz", "/hello/x/a%00b"] {
            assert_eq!(at(bad), Err(StatusCode::BAD_REQUEST), "{bad}");
        }
        for bad in ["../other/main.js", "%2E%2E/other/main.js", "sub%20dir/../../other/main.js", "sub%20dir/.git/config", "%2Fetc%2Fpasswd", "..%5Cother%5Cmain.js"] {
            let r = at(&format!("/hello/x/{bad}"));
            assert!(matches!(r, Err(StatusCode::FORBIDDEN | StatusCode::NOT_FOUND)), "{bad}: {r:?}");
        }
        assert_eq!(at("/hello/x/../other/main.js"), Err(StatusCode::FORBIDDEN));
    }

    #[cfg(unix)]
    #[test]
    fn kein_symlink_nach_draussen() {
        let root = tmp("link");
        std::os::unix::fs::symlink(root.join("other"), root.join("hello/raus")).unwrap();
        std::os::unix::fs::symlink(root.join("other/main.js"), root.join("hello/leak.js")).unwrap();
        for bad in ["raus/main.js", "leak.js"] {
            assert_eq!(resolve(&root, &format!("/hello/x/{bad}")), Err(StatusCode::FORBIDDEN), "{bad}");
        }
    }

    #[test]
    fn antwort_mit_typ_und_cors() {
        let root = tmp("antwort");
        let req = |method: &str, rest: &str, origin: Option<&str>| {
            let mut b = Request::builder().method(method).uri(format!("plugin://localhost/hello/1.0.0/{rest}"));
            if let Some(o) = origin {
                b = b.header(header::ORIGIN, o);
            }
            respond(&root, &b.body(Vec::new()).unwrap())
        };
        let res = req("GET", "main.js?n=2", Some("http://tauri.localhost"));
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "text/javascript; charset=utf-8");
        assert_eq!(res.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "http://tauri.localhost");
        assert_eq!(res.body(), b"export {}");
        assert_eq!(req("GET", "sub%20dir/%C3%A4.wasm", None).headers()[header::CONTENT_TYPE], "application/wasm");
        // Fremder Origin und fehlender Origin bekommen kein CORS.
        assert!(req("GET", "main.js", Some("http://evil.example")).headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
        assert!(req("GET", "main.js", None).headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
        let head = req("HEAD", "main.js", None);
        assert_eq!((head.status(), head.body().len()), (StatusCode::OK, 0));
        assert_eq!(req("POST", "main.js", None).status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(req("GET", "sub%20dir/.git/config", None).status(), StatusCode::FORBIDDEN);
    }
}
