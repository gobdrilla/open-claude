//! Erweiterungen entwickeln: einen Ordner pruefen (dieselben Regeln wie beim Installieren) und "Aus Ordner entwickeln":
//! einmal bestaetigen, installieren, dann den Ordner beobachten und jede Aenderung ohne weitere Frage uebernehmen.
//!
//! Ablauf je Aenderung: der Beobachter merkt sich das neue Manifest (`pending`) und meldet "plugin-dev"; die Seite prueft es mit
//! parsePluginManifest (dieselben Feldregeln wie beim Laden) und ruft app_plugin_dev_apply. Neue Rechte fragt Rust nach.
//! Die Verbindung lebt nur im Speicher: App-Ende, "Beenden", Entfernen oder eine Installation von woanders loesen sie.

use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::files::{contained, local_disk};
use crate::git::blocking;
use crate::plugin_proc::{guard, plain};
use crate::plugins::{self, Origin};

struct Link {
    src: PathBuf,
    /// Manifest, dessen Rechte bestaetigt sind.
    confirmed: Value,
    /// Neuer Stand, den die Seite noch pruefen und uebernehmen muss (Manifesttext).
    pending: Option<String>,
    error: String,
    alive: Arc<AtomicBool>,
}

static LINKS: LazyLock<Mutex<HashMap<String, Link>>> = LazyLock::new(Default::default);

/// Verbindung loesen (auch ohne Verbindung aufrufbar).
pub(crate) fn unlink(id: &str) {
    if let Some(l) = guard(&LINKS).remove(id) {
        l.alive.store(false, Ordering::Relaxed);
    }
}

// ---------- Pruefen ----------

#[derive(Serialize, Default)]
pub struct Report {
    /// Manifesttext, wenn lesbar; die Feldregeln prueft die Seite (manifest.ts).
    manifest: Option<String>,
    errors: Vec<String>,
    /// Befund der Rust-Feldregeln (plugins::check_manifest); die Seite zeigt ihn nur, wenn ihre eigenen nichts finden.
    rule: Option<String>,
    warnings: Vec<String>,
}

/// Ordner auf einem lokalen Laufwerk, aufgeloest (auch ueber eine Junction nicht ins Netz).
fn folder(src: &str) -> Result<PathBuf, String> {
    let remote = || tr!("Nur Ordner auf einem lokalen Laufwerk", "Only folders on a local drive");
    if !local_disk(src) {
        return Err(remote());
    }
    let dir = Path::new(src).canonicalize().map_err(|e| tr!("Ordner nicht gefunden: {e}", "Folder not found: {e}"))?;
    if !local_disk(&dir.to_string_lossy()) {
        return Err(remote());
    }
    if !dir.is_dir() {
        return Err(tr!("Kein Ordner: {src}", "Not a folder: {src}"));
    }
    Ok(dir)
}

/// Grammatiken und Konfigurationen aus contributes.languages muessen Dateien im Ordner sein.
fn check_languages(dir: &Path, m: &Value) -> Vec<String> {
    let mut wanted = Vec::new();
    for l in m["contributes"]["languages"].as_array().into_iter().flatten() {
        let g = &l["grammar"];
        wanted.extend([&g["path"], &l["configuration"]].into_iter().chain(g["embedded"].as_object().into_iter().flat_map(|o| o.values())).filter_map(Value::as_str));
    }
    wanted.sort_unstable();
    wanted.dedup();
    wanted
        .into_iter()
        .filter(|rel| !contained(&dir.to_string_lossy(), rel).is_ok_and(|f| f.is_file()))
        .map(|rel| {
            let shown = crate::plugin_proc::shown(rel, 200);
            tr!("Datei fehlt: {shown}", "File is missing: {shown}")
        })
        .collect()
}

/// `main` aus dem Manifest muss eine Datei im Ordner sein.
fn check_main(dir: &Path, m: &Value) -> Result<(), String> {
    let Some(main) = m["main"].as_str() else { return Ok(()) };
    let shown = crate::plugin_proc::shown(main, 200);
    let file = contained(&dir.to_string_lossy(), main).map_err(|_| tr!("main liegt außerhalb des Ordners: {shown}", "main is outside the folder: {shown}"))?;
    if !file.is_file() {
        return Err(tr!("main fehlt: {shown}", "main is missing: {shown}"));
    }
    Ok(())
}

/// Manifest, main und Groessengrenzen; `skip_modules` wie beim Entwickeln (node_modules wird dann nicht kopiert).
fn inspect(dir: &Path, skip_modules: bool) -> Report {
    let mut r = Report::default();
    match plugins::read_manifest(dir) {
        Ok((text, _)) => {
            if let Ok(m) = serde_json::from_str::<Value>(&text) {
                r.rule = plugins::check_manifest(&m).err();
                r.errors.extend(check_main(dir, &m).err());
                r.errors.extend(check_languages(dir, &m));
            }
            r.manifest = Some(text);
        }
        Err(e) => r.errors.push(e),
    }
    r.errors.extend(plugins::walk(dir, skip_modules, &mut |_, _| Ok(())).err());
    r
}

/// Ordner pruefen wie vor einem Installieren, dazu der Unicode-Scan wie bei Git. Nichts wird ausgefuehrt oder kopiert.
#[tauri::command]
pub async fn app_plugin_check(src: String) -> Result<Report, String> {
    blocking(move || {
        let dir = folder(&src)?;
        let mut r = inspect(&dir, false);
        // Nur innerhalb der Grenzen scannen: sonst liest der Scan beliebig viel.
        if plugins::walk(&dir, false, &mut |_, _| Ok(())).is_ok() {
            r.warnings = crate::plugin_git::unicode_findings(&dir);
        }
        Ok(r)
    })
    .await
}

// ---------- Entwickeln ----------

/// Stand des Ordners: Pfade, Groessen und Aenderungszeiten, ohne .git und node_modules.
fn fingerprint(dir: &Path) -> Result<u64, String> {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    plugins::walk(dir, true, &mut |rel, meta| {
        rel.hash(&mut h);
        if let Some(m) = meta {
            (m.len(), m.modified().ok()).hash(&mut h);
        }
        Ok(())
    })?;
    Ok(h.finish())
}

/// Uebernommen wird erst, was eine Runde lang gleich geblieben ist (halb geschriebene Builds).
#[derive(Default)]
struct Stable {
    applied: u64,
    last: u64,
}

impl Stable {
    fn take(&mut self, now: u64) -> bool {
        let take = now != self.applied && now == self.last;
        self.last = now;
        if take {
            self.applied = now;
        }
        take
    }

    /// Ordner nicht lesbar: danach alles neu melden, auch den schon uebernommenen Stand (der Fehler bliebe sonst stehen).
    fn lost(&mut self) {
        *self = Stable::default();
    }
}

fn watch(app: AppHandle, id: String, src: PathBuf, start: u64, alive: Arc<AtomicBool>) {
    let mut s = Stable { applied: start, last: start };
    while alive.load(Ordering::Relaxed) {
        std::thread::sleep(Duration::from_secs(1));
        let (pending, error) = match fingerprint(&src) {
            // Ordner weg (Clean-Build) oder zu gross: melden, weiter beobachten.
            Err(e) => {
                s.lost();
                (None, e)
            }
            Ok(fp) => {
                if !s.take(fp) {
                    continue;
                }
                match plugins::read_manifest(&src) {
                    Ok((_, other)) if other != id => (None, tr!("Das Manifest hat jetzt eine andere id ({other})", "The manifest now has a different id ({other})")),
                    Ok((text, _)) => (Some(text), String::new()),
                    Err(e) => (None, e),
                }
            }
        };
        {
            let mut links = guard(&LINKS);
            // Nur die eigene Verbindung: inzwischen geloest oder neu angelegt?
            let Some(l) = links.get_mut(&id).filter(|l| Arc::ptr_eq(&l.alive, &alive)) else { break };
            if pending.is_none() && l.error == error {
                continue;
            }
            l.pending = pending;
            l.error = error;
        }
        let _ = app.emit("plugin-dev", ());
    }
}

/// "Aus Ordner entwickeln": fragt (mit dem Hinweis auf spaetere Uebernahme), installiert und beobachtet. Liefert die id.
#[tauri::command]
pub async fn app_plugin_dev(app: AppHandle, src: String) -> Result<Option<String>, String> {
    if crate::safemode::on() {
        return Err(tr!("Im abgesicherten Modus nicht verfügbar", "Not available in safe mode"));
    }
    blocking(move || {
        let dir = folder(&src)?;
        // Vor dem Kopieren: was waehrend Frage und Installation geschrieben wird, faellt dem Beobachter noch auf.
        let start = fingerprint(&dir)?;
        let origin = Origin {
            dev: true,
            extra: tr!(
                "\n\n⚠ Entwicklungsmodus: Änderungen in diesem Ordner werden ab jetzt ohne weitere Frage übernommen und ausgeführt, \
                 bis die App beendet oder die Entwicklung gestoppt wird.",
                "\n\n⚠ Development mode: from now on changes in this folder are taken over and run without a further question, \
                 until the app ends or development is stopped."
            ),
            ..Origin::default()
        };
        // Bis die Verbindung steht: ein wartendes Entfernen oder Installieren liefe sonst dazwischen.
        let _one = guard(&plugins::BUSY);
        let Some(id) = plugins::install_held(&app, &dir.to_string_lossy(), origin)? else { return Ok(None) };
        let alive = Arc::new(AtomicBool::new(true));
        let link = Link { src: dir.clone(), confirmed: plugins::installed_manifest(&app, &id)?, pending: None, error: String::new(), alive: alive.clone() };
        unlink(&id);
        guard(&LINKS).insert(id.clone(), link);
        let (app, watched) = (app.clone(), id.clone());
        std::thread::spawn(move || watch(app, watched, dir, start, alive));
        Ok(Some(id))
    })
    .await
}

#[derive(Serialize)]
pub struct Dev {
    id: String,
    src: String,
    pending: Option<String>,
    error: String,
}

/// Laufende Verbindungen (auch nach einem Reload der Seite).
#[tauri::command]
pub fn app_plugin_dev_list() -> Vec<Dev> {
    guard(&LINKS).iter().map(|(id, l)| Dev { id: id.clone(), src: plain(l.src.clone()).to_string_lossy().into_owned(), pending: l.pending.clone(), error: l.error.clone() }).collect()
}

#[tauri::command]
pub fn app_plugin_dev_stop(id: String) {
    unlink(&id);
}

/// Rechte, die `new` gegenueber dem bestaetigten Manifest dazubekommt (Name fuer den Dialog).
fn escalation(old: &Value, new: &Value) -> Vec<String> {
    let mut v = Vec::new();
    if new["main"].is_string() && !old["main"].is_string() {
        v.push(tr!("Eigener Code in der App", "Own code in the app"));
    }
    if new["permissions"]["process"] == true && old["permissions"]["process"] != true {
        v.push(tr!("Programme starten", "Start programs"));
    }
    let tools = |m: &Value| m["contributes"]["mcpTools"].as_array().cloned().unwrap_or_default();
    let have = tools(old);
    for t in tools(new).iter().filter(|t| !have.contains(t)) {
        let name = crate::plugin_proc::shown(t["name"].as_str().unwrap_or("?"), 40);
        let write = if t["readOnly"] == true { tr!("lesend", "read") } else { tr!("schreibend", "write") };
        v.push(tr!("Werkzeug für Claude: {name} ({write})", "Tool for Claude: {name} ({write})"));
    }
    let servers = |m: &Value| m["contributes"]["languageServers"].as_array().cloned().unwrap_or_default();
    let have = servers(old);
    for s in servers(new).iter().filter(|s| !have.contains(s)) {
        let name = crate::plugin_proc::shown(s["command"].as_str().unwrap_or("?"), 64);
        v.push(tr!("Language-Server: {name}", "Language server: {name}"));
    }
    v
}

/// Hoechstens 8 Zeilen (der Dialog hat begrenzten Platz), der Rest gezaehlt.
fn bullets(rights: &[String]) -> String {
    let mut list = rights.iter().take(8).map(|x| format!("• {x}")).collect::<Vec<_>>().join("\n");
    let more = rights.len().saturating_sub(8);
    if more > 0 {
        list += &format!("\n(+{more})");
    }
    list
}

/// Vorgemerkten Stand uebernehmen. `text`: das Manifest, das die Seite geprueft hat; `error`: ihr Befund (dann bleibt alles).
/// true = neu kopiert.
#[tauri::command]
pub async fn app_plugin_dev_apply(app: AppHandle, id: String, text: String, error: Option<String>) -> Result<bool, String> {
    blocking(move || {
        // Wie beim Installieren: eine zur Zeit, und Entfernen kommt nicht dazwischen.
        let _one = guard(&plugins::BUSY);
        let (src, confirmed) = {
            let mut links = guard(&LINKS);
            let Some(l) = links.get_mut(&id).filter(|l| l.pending.as_deref() == Some(&*text)) else { return Ok(false) };
            l.pending = None;
            l.error = error.clone().unwrap_or_default();
            (l.src.clone(), l.confirmed.clone())
        };
        if error.is_some() {
            return Ok(false);
        }
        let done = reload(&app, &id, &text, &src, &confirmed);
        if let Some(l) = guard(&LINKS).get_mut(&id) {
            match &done {
                Ok(asked) => {
                    l.error.clear();
                    if let Some(m) = asked {
                        l.confirmed = m.clone();
                    }
                }
                Err(e) => l.error = e.clone(),
            }
        }
        done.map(|_| true)
    })
    .await
}

/// Liefert das neue bestaetigte Manifest, wenn nachgefragt wurde.
fn reload(app: &AppHandle, id: &str, text: &str, src: &Path, confirmed: &Value) -> Result<Option<Value>, String> {
    let r = inspect(src, true);
    if let Some(e) = r.rule.into_iter().chain(r.errors).next() {
        return Err(e);
    }
    let new: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    // Der Dialog zeigt `text`, nicht den Stand auf der Platte: auch ihn pruefen.
    plugins::check_manifest(&new)?;
    let more = escalation(confirmed, &new);
    if !more.is_empty() {
        let name = new["name"].as_str().unwrap_or(id);
        let list = bullets(&more);
        let ask = tr!(
            "Die Erweiterung „{name}“ ({id}), die du gerade entwickelst, verlangt neue Rechte:\n\n{list}\n\nOhne Erlaubnis bleibt der laufende Stand.",
            "The extension “{name}” ({id}) you are developing asks for new permissions:\n\n{list}\n\nWithout permission the running version stays."
        );
        if !crate::plugin_proc::confirm(app, tr!("Neue Rechte erlauben?", "Allow new permissions?"), ask, tr!("Erlauben", "Allow"), tr!("Nicht erlauben", "Don't allow"))? {
            crate::plugin_proc::log(app, id, "dev-deny", "", "");
            return Err(tr!("Neue Rechte abgelehnt, der bisherige Stand läuft weiter", "New permissions declined, the previous version keeps running"));
        }
    }
    // Waehrend der Frage gestoppt oder entfernt?
    if !guard(&LINKS).contains_key(id) {
        return Ok(None);
    }
    plugins::place(app, src, id, text, &plain(src.to_path_buf()).to_string_lossy(), true)?;
    crate::plugin_proc::log(app, id, "dev-reload", "", "");
    Ok((!more.is_empty()).then_some(new))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn erst_stabil_uebernehmen() {
        let mut s = Stable { applied: 1, last: 1 };
        assert!(!s.take(1));
        // Erste Sichtung und weitere Aenderung warten, dann genau einmal.
        assert!(!s.take(2) && !s.take(3));
        assert!(s.take(3));
        assert!(!s.take(3));
        // Ordner kurz weg: derselbe Stand kommt wieder, nach einer stabilen Runde.
        s.lost();
        assert!(!s.take(3));
        assert!(s.take(3));
    }

    #[test]
    fn neue_rechte() {
        let tool = |d: &str, ro: bool| json!({ "name": "x", "description": d, "readOnly": ro });
        let old = json!({ "main": "a.js", "contributes": { "mcpTools": [tool("a", true)] } });
        assert!(escalation(&old, &old).is_empty());
        assert!(escalation(&old, &json!({ "main": "b.js" })).is_empty());
        assert_eq!(escalation(&old, &json!({ "main": "a.js", "permissions": { "process": true } })).len(), 1);
        assert_eq!(escalation(&old, &json!({ "contributes": { "mcpTools": [tool("a", false)] } })).len(), 1);
        assert_eq!(escalation(&old, &json!({ "contributes": { "mcpTools": [tool("b", true)] } })).len(), 1);
        assert_eq!(escalation(&json!({}), &json!({ "main": "a.js" })).len(), 1);
        let many: Vec<String> = (0..11).map(|i| i.to_string()).collect();
        assert!(bullets(&many).ends_with("• 7\n(+3)"));
        assert!(!bullets(&many[..8]).contains('+'));
    }

    #[test]
    fn pruefen_und_stand() {
        let dir = crate::test_util::Tmp::new("plugin-dev");
        std::fs::write(dir.join("manifest.json"), r#"{"id":"a","name":"A","version":"1.0.0","main":"../x.js"}"#).unwrap();
        assert_eq!(inspect(&dir, true).errors.len(), 1);
        std::fs::write(dir.join("manifest.json"), r#"{"id":"a","name":"A","version":"1.0.0","main":"main.js"}"#).unwrap();
        assert_eq!(inspect(&dir, true).errors.len(), 1);
        std::fs::write(dir.join("main.js"), "export {}").unwrap();
        assert!(inspect(&dir, true).errors.is_empty());
        let a = fingerprint(&dir).unwrap();
        std::fs::create_dir_all(dir.join("node_modules/p")).unwrap();
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(dir.join("node_modules/p/i.js"), "x").unwrap();
        std::fs::write(dir.join(".git/HEAD"), "x").unwrap();
        assert_eq!(fingerprint(&dir).unwrap(), a);
        std::fs::write(dir.join("main.js"), "export const x = 1").unwrap();
        assert_ne!(fingerprint(&dir).unwrap(), a);
    }
}
