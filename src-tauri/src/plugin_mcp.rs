//! Werkzeuge der Plugins fuer Claude (`contributes.mcpTools`, Vertrag src/lib/plugins/atelier-editor.d.ts), eingehaengt in ide.rs.
//! Name bei Claude: `<pluginId>__<name>`. Die Definition liest Rust selbst von der Platte, die Seite meldet nur, welche Plugins an sind.
//!
//! Freigabe immer nativ (Grenze wie in plugin_proc.rs): lesende Werkzeuge einmal je Definition (SHA-256 in `plugin-mcp-grants.json`),
//! schreibende bei jedem Aufruf mit allen Parametern. Den Handler ruft die Seite auf (ide::ask, host.svelte.ts callTool).

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, Runtime};

use crate::lsp::guard;
use crate::plugin_proc::{confirm_ex, hidden, load, log, save, shown, ASK};

/// Laden des Plugins und Handler zusammen; die Zeit im Freigabedialog zaehlt nicht mit. Fuer Claude zaehlt sie: darum `timeout` in
/// mods/atelier/.claude-plugin/plugin.json (Standard waeren 60 s bis zur ersten Antwort).
const TIMEOUT: u64 = 60;
/// Mehr Parameter kann niemand im Dialog pruefen.
const MAX_ARGS: usize = 256 * 1024;
const MAX_DESCRIPTION: usize = 1000;

/// Eingeschaltete Plugins mit Nummer der Einschaltung: aus und wieder an (oder Reload) waehrend einer Frage macht die Antwort ungueltig.
static ON: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);
/// Lesen-Aendern-Schreiben der Freigabedatei.
static FILE: Mutex<()> = Mutex::new(());

/// Plugin-ID -> Werkzeug -> Hash der bestaetigten Definition.
type Grants = BTreeMap<String, BTreeMap<String, String>>;

/// Von der Seite (host.svelte.ts sync): alle eingeschalteten Plugins mit Code.
#[tauri::command]
pub fn plugin_mcp_on(ids: Vec<String>) {
    let mut on = guard(&ON);
    let old = on.take().unwrap_or_default();
    *on = Some(ids.into_iter().filter(|i| crate::plugins::valid_id(i)).map(|i| (i.clone(), old.get(&i).copied().unwrap_or_else(|| NEXT.fetch_add(1, Ordering::Relaxed)))).collect());
}

/// WebView neu geladen: nichts ist an, bis die neue Seite sich meldet; offene Fragen gelten nicht mehr.
pub fn reset<R: Runtime>(app: &AppHandle<R>) {
    *guard(&ON) = None;
    // Volltexte (Parameter), die ein Beenden bei offener Frage liegen liess.
    let Ok(dir) = logs(app) else { return };
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if e.file_name().to_string_lossy().starts_with(QUESTION) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Anfang der Volltext-Dateien, im gesperrten Protokollordner: Plugins sollen den gezeigten Text nicht austauschen.
const QUESTION: &str = ".frage-";

fn logs<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("plugin-logs"))
}

fn on(plugin: &str) -> Option<u64> {
    guard(&ON).as_ref()?.get(plugin).copied()
}

fn grants_file<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("plugin-mcp-grants.json"))
}

/// Plugin entfernt oder aus anderer Quelle: Freigaben weg. Gilt als aus, bis die Seite es wieder meldet (offene Frage verfaellt).
pub(crate) fn forget<R: Runtime>(app: &AppHandle<R>, plugin: &str) {
    let _lock = guard(&FILE);
    if let Some(m) = guard(&ON).as_mut() {
        m.remove(plugin);
    }
    if let Ok(f) = grants_file(app) {
        let mut g: Grants = load(&f);
        if g.remove(plugin).is_some() {
            if let Err(e) = save(&f, &g) {
                eprintln!("{}: {e}", f.display());
            }
        }
    }
}

/// Werkzeuge des Plugins mit erteilter Freigabe.
pub(crate) fn granted_tools<R: Runtime>(app: &AppHandle<R>, plugin: &str) -> Vec<String> {
    grants_file(app).ok().and_then(|f| load::<Grants>(&f).remove(plugin)).map(|g| g.into_keys().collect()).unwrap_or_default()
}

#[derive(Debug, PartialEq)]
struct Tool {
    name: String,
    description: String,
    schema: Value,
    read_only: bool,
}

impl Tool {
    /// Regeln wie manifest.ts. Ungueltig = None: ein kaputter Eintrag darf Claude nicht die ganze Liste (samt Kern-Tools) verderben.
    fn parse(t: &Value) -> Option<Tool> {
        let name = t["name"].as_str().filter(|n| crate::plugins::TOOL.is_match(n))?;
        let description = t["description"].as_str().filter(|d| !d.is_empty() && d.encode_utf16().count() <= MAX_DESCRIPTION)?;
        let schema = Some(&t["inputSchema"]).filter(|s| s["type"] == "object")?;
        Some(Tool { name: name.into(), description: description.into(), schema: schema.clone(), read_only: t["readOnly"].as_bool()? })
    }

    fn hash(&self) -> String {
        let def = json!([self.name, self.description, self.schema, self.read_only]).to_string();
        Sha256::digest(def.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
    }
}

fn parse_tools(m: &Value) -> Vec<Tool> {
    let mut out: Vec<Tool> = vec![];
    for t in m["contributes"]["mcpTools"].as_array().into_iter().flatten().filter_map(Tool::parse) {
        if out.iter().all(|o| o.name != t.name) {
            out.push(t);
        }
    }
    out
}

fn manifest<R: Runtime>(app: &AppHandle<R>, plugin: &str) -> Result<Value, String> {
    let m = crate::plugins::installed_manifest(app, plugin)?;
    crate::plugins::check_manifest(&m)?;
    Ok(m)
}

/// Werkzeuge aller eingeschalteten Plugins fuer tools/list.
pub(crate) async fn list<R: Runtime>(app: &AppHandle<R>) -> Vec<Value> {
    if crate::safemode::on() {
        return vec![];
    }
    // Sitzung gleich nach dem App-Start: Claude fragt die Liste nur einmal ab, also kurz auf die Meldung der Seite warten.
    for _ in 0..50 {
        if guard(&ON).is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let mut ids: Vec<String> = guard(&ON).as_ref().map(|m| m.keys().cloned().collect()).unwrap_or_default();
    if ids.is_empty() {
        return vec![];
    }
    ids.sort();
    let app = app.clone();
    let read = move || {
        let mut out = vec![];
        for id in ids {
            let Ok(m) = manifest(&app, &id) else { continue };
            out.extend(parse_tools(&m).into_iter().map(|t| {
                json!({
                    "name": format!("{id}__{}", t.name),
                    "description": t.description,
                    "inputSchema": t.schema,
                    "annotations": if t.read_only { json!({ "readOnlyHint": true }) } else { json!({ "destructiveHint": true }) },
                })
            }));
        }
        Ok(out)
    };
    crate::git::blocking(read).await.unwrap_or_default()
}

/// tools/call fuer `<pluginId>__<name>`: Freigabe, dann der Handler in der Seite.
pub(crate) async fn call<R: Runtime>(app: &AppHandle<R>, repo: &str, full: &str, args: &Value) -> Result<String, String> {
    // Plugin-IDs haben kein `_`, der erste Trenner ist also eindeutig.
    let (plugin, tool) = full.split_once("__").ok_or_else(|| tr!("Tool unbekannt: {full}", "Unknown tool: {full}"))?;
    let run = on(plugin).ok_or_else(|| tr!("Erweiterung „{plugin}“ ist nicht installiert oder ausgeschaltet", "Extension “{plugin}” is not installed or is switched off"))?;
    // arguments darf in MCP fehlen.
    let args = if args.is_null() { json!({}) } else { args.clone() };
    if !args.is_object() {
        return Err(tr!("arguments muss ein Objekt sein", "arguments must be an object"));
    }
    if args.to_string().len() > MAX_ARGS {
        return Err(tr!("Parameter sind größer als 256 KiB", "Parameters are larger than 256 KiB"));
    }
    // Faellt dieser Aufruf weg (Claude hat aufgegeben), ist `alive` tot und allow fuehrt nichts mehr aus.
    let alive = Arc::new(());
    {
        let (app, plugin, tool, repo, args, alive) = (app.clone(), plugin.to_string(), tool.to_string(), repo.to_string(), args.clone(), Arc::downgrade(&alive));
        // Protokoll vor dem Handler: bricht Claude ab, faellt der Rest dieser Funktion weg.
        crate::git::blocking(move || {
            allow(&app, &plugin, run, &tool, &repo, &args, &alive)?;
            log(&app, &plugin, "mcp", &repo, &tool);
            Ok(())
        })
        .await?;
    }
    let start = Instant::now();
    let mut r = crate::ide::ask(app, repo, full, &args, TIMEOUT).await;
    if r.is_err() && start.elapsed() >= Duration::from_secs(TIMEOUT) {
        r = Err(tr!(
            "Keine Antwort nach {TIMEOUT} s. Das Werkzeug läuft womöglich weiter und kann schon etwas geändert haben: vor einem neuen Aufruf prüfen.",
            "No answer after {TIMEOUT} s. The tool may still be running and may already have changed something: check before calling it again."
        ));
    }
    if r.is_err() {
        let (app, plugin, tool, repo) = (app.clone(), plugin.to_string(), tool.to_string(), repo.to_string());
        let _ = crate::git::blocking(move || {
            log(&app, &plugin, "mcp-error", &repo, &tool);
            Ok(())
        })
        .await;
    }
    r
}

/// Versteckte Zeichen maskieren, Zeilenumbrueche (des formatierten JSON) behalten.
fn visible(s: &str) -> String {
    s.chars().map(|c| if c != '\n' && hidden(c) { c.escape_default().to_string() } else { c.to_string() }).collect()
}

fn pretty(v: &Value) -> String {
    visible(&serde_json::to_string_pretty(v).unwrap_or_default())
}

/// Freigabe pruefen, sonst nativ fragen. Blockiert.
fn allow<R: Runtime>(app: &AppHandle<R>, plugin: &str, run: u64, tool: &str, repo: &str, args: &Value, alive: &Weak<()>) -> Result<(), String> {
    let read = || -> Result<(Value, Tool), String> {
        let m = manifest(app, plugin)?;
        let t = parse_tools(&m).into_iter().find(|t| t.name == tool).ok_or_else(|| tr!("Tool unbekannt: {plugin}__{tool}", "Unknown tool: {plugin}__{tool}"))?;
        Ok((m, t))
    };
    let file = grants_file(app)?;
    let granted = |t: &Tool| t.read_only && load::<Grants>(&file).get(plugin).and_then(|g| g.get(tool)) == Some(&t.hash());
    if granted(&read()?.1) {
        return Ok(());
    }
    // Eine Frage zur Zeit, auch gegenueber plugin_proc. Danach neu lesen: eben erteilt, geaendert oder ausgeschaltet?
    let _ask = guard(&ASK);
    let cancelled = || tr!("Abgebrochen: Erweiterung ausgeschaltet, geändert oder App neu geladen", "Cancelled: extension switched off, changed or app reloaded");
    let current = || on(plugin) == Some(run) && alive.strong_count() > 0;
    let (m, t) = read()?;
    if !current() {
        return Err(cancelled());
    }
    if granted(&t) {
        return Ok(());
    }
    let (text, details) = question(&m, plugin, &t, repo, args);
    let title = if t.read_only { tr!("Claude darf Werkzeug nutzen?", "Allow Claude to use tool?") } else { tr!("Werkzeug ausführen?", "Run tool?") };
    let yes = if t.read_only { tr!("Erlauben", "Allow") } else { tr!("Einmal ausführen", "Run once") };
    // Je Frage eine eigene Datei: haelt ein Editor die vorige fest, geht es trotzdem weiter.
    let full = logs(app)?.join(format!("{QUESTION}{}.txt", NEXT.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(full.with_file_name("")).and_then(|()| std::fs::write(&full, details)).map_err(|e| e.to_string())?;
    let ok = confirm_ex(app, title, text, None, Some(&full), yes, tr!("Nicht erlauben", "Don't allow"));
    // Parameter nicht liegen lassen.
    let _ = std::fs::remove_file(&full);
    if !ok {
        log(app, plugin, "mcp-deny", repo, tool);
        return Err(tr!("Vom Nutzer abgelehnt: {plugin}__{tool}", "Declined by the user: {plugin}__{tool}"));
    }
    // Unter FILE: Entfernen (forget) kommt nicht zwischen Pruefen und Eintragen.
    let _file = guard(&FILE);
    let hash = t.hash();
    // Auch die Version: ein Update waehrend der Frage bringt anderen Code als den gezeigten.
    if !current() || read().ok().is_none_or(|(now, t)| t.hash() != hash || now["version"] != m["version"]) {
        log(app, plugin, "mcp-cancelled", repo, tool);
        return Err(cancelled());
    }
    log(app, plugin, "mcp-grant", repo, tool);
    if t.read_only {
        let mut g: Grants = load(&file);
        g.entry(plugin.into()).or_default().insert(tool.into(), hash);
        save(&file, &g)?;
    }
    Ok(())
}

/// Dialogtext und Volltext fuer "Alles anzeigen" (Definition, bei schreibenden Werkzeugen zuerst alle Parameter).
fn question(m: &Value, plugin: &str, t: &Tool, repo: &str, args: &Value) -> (String, String) {
    const INLINE: usize = 400;
    let (name, version) = (m["name"].as_str().unwrap_or(plugin), m["version"].as_str().unwrap_or("?"));
    let (tool, project, about) = (&t.name, shown(repo, 300), shown(&t.description, INLINE));
    let head = tr!(
        "Erweiterung: „{name}“ ({plugin}, Version {version})\nWerkzeug: {tool}\nProjekt: {project}\n\nBeschreibung der Erweiterung:\n{about}",
        "Extension: “{name}” ({plugin}, version {version})\nTool: {tool}\nProject: {project}\n\nDescription by the extension:\n{about}"
    );
    let (description, schema) = (shown(&t.description, MAX_DESCRIPTION), pretty(&t.schema));
    let def = tr!("Beschreibung:\n{description}\n\nSchema der Parameter:\n{schema}", "Description:\n{description}\n\nParameter schema:\n{schema}");
    if t.read_only {
        let text = tr!(
            "{head}\n\nDas Werkzeug liest nach eigener Angabe nur. Die Freigabe gilt in allen Projekten, bis sich seine Definition ändert.",
            "{head}\n\nThe tool states that it only reads. The permission applies in all projects until its definition changes."
        );
        return (text, def);
    }
    let all = pretty(args);
    let short = if all.chars().count() <= INLINE && all.lines().count() <= 12 {
        all.clone()
    } else {
        shown(&args.to_string(), INLINE) + "\n" + &tr!("Vollständig mit „Alles anzeigen“.", "In full with “Show all”.")
    };
    let text = tr!(
        "{head}\n\nParameter:\n{short}\n\nDas Werkzeug kann etwas verändern, darum fragt L'Atelier bei jedem Aufruf.",
        "{head}\n\nParameters:\n{short}\n\nThe tool can change things, so L'Atelier asks on every call."
    );
    (text, tr!("Parameter:\n{all}\n\n{def}", "Parameters:\n{all}\n\n{def}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decl() -> Value {
        json!({ "name": "zahl", "description": "Zaehlt", "inputSchema": { "type": "object" }, "readOnly": true })
    }

    #[test]
    fn definition_geprueft_und_gehasht() {
        let t = Tool::parse(&decl()).unwrap();
        for (k, v) in [("name", json!("zahl2")), ("description", json!("Anders")), ("inputSchema", json!({ "type": "object", "x": 1 })), ("readOnly", json!(false))] {
            let mut d = decl();
            d[k] = v;
            assert_ne!(Tool::parse(&d).unwrap().hash(), t.hash(), "{k}");
        }
        for (k, v) in [("name", json!("Gross")), ("description", json!("")), ("description", json!("x".repeat(1001))), ("inputSchema", json!({})), ("inputSchema", json!(null)), ("readOnly", json!("ja")), ("readOnly", json!(null))] {
            let mut d = decl();
            d[k] = v;
            assert_eq!(Tool::parse(&d), None, "{k}");
        }
        // Kaputte und doppelte Eintraege fallen heraus, der Rest bleibt.
        assert_eq!(parse_tools(&json!({ "contributes": { "mcpTools": [{ "name": "x" }, decl(), decl()] } })).len(), 1);
        assert!(parse_tools(&json!({})).is_empty());
    }

    #[test]
    fn frage_zeigt_alle_parameter() {
        let m = json!({ "name": "Test", "version": "1.0.0" });
        let mut t = Tool::parse(&decl()).unwrap();
        t.read_only = false;
        let args = json!({ "text": format!("{}ENDE\u{202E}", "x".repeat(100_000)) });
        let (text, details) = question(&m, "test", &t, "C:\\p", &args);
        assert!(text.chars().count() < 1500 && text.contains("„Alles anzeigen“"), "{text}");
        assert!(details.contains("ENDE\\u{202e}") && !details.contains('\u{202E}'));
        let (text, _) = question(&m, "test", &t, "C:\\p", &json!({ "a": 1 }));
        assert!(text.contains("\"a\": 1") && !text.contains("Vollständig"));
    }
}
