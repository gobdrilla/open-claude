//! Plugins (API v2, src/lib/plugins/atelier-editor.d.ts): Ordner `<app_data_dir>/plugins/<id>/` mit manifest.json, optional mit gebautem JS-Modul.
//! Rust listet, installiert (Ordner kopieren) und entfernt sie und liefert ihre Dateien ueber das Schema `plugin://<id>/<version>/<pfad>`.
//! Parsen und Pruefen der Manifest-Felder macht das Frontend (src/lib/plugins/manifest.ts); hier nur, was die Ablage sicher macht.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::http::{header, HeaderValue, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, State};

use crate::files::{rename_retry, within};
use crate::git::{blocking, device};
use crate::preview::{content_type, percent_decode, status};

const MAX_MANIFEST: u64 = 256 * 1024;
/// Obergrenzen beim Installieren: ein Plugin ist ein gebautes Modul mit ein paar Zusatzdateien, kein Repo.
const MAX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DEPTH: usize = 12;
const MAX_FILES: usize = 10_000;
/// Stempeldatei der Installation (Zeitstempel): geht in `rev` ein, damit auch ein geaenderter Chunk das Plugin neu laedt.
const STAMP: &str = ".installed";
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

/// Befunde der Plugins (ctx.editor.setDiagnostics) fuer getDiagnostics im IDE-Protokoll: (Projekt, Plugin, Datei-URI) -> LSP-Diagnostics.
#[derive(Default)]
pub struct PluginDiags(Mutex<HashMap<(PathBuf, String, String), Vec<Value>>>);

impl PluginDiags {
    /// Wie Lsps::diagnostics: [{uri, diagnostics:[{message, severity, range, source}]}] fuer das Projekt, optional nur eine Datei.
    pub fn diagnostics(&self, repo: &str, uri: Option<&str>) -> Vec<Value> {
        let Ok(root) = Path::new(repo).canonicalize() else { return vec![] };
        let want = uri.map(crate::lsp::norm);
        let map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let mut by_uri: HashMap<&String, Vec<Value>> = HashMap::new();
        for ((r, _, u), list) in map.iter() {
            if *r != root || want.as_ref().is_some_and(|w| *w != crate::lsp::norm(u)) {
                continue;
            }
            let items = by_uri.entry(u).or_default();
            for d in list {
                let mut d = d.clone();
                d["severity"] = crate::lsp::severity(d["severity"].as_u64()).into();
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

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("plugins"))
}

/// Ordner nur fuer ein Plugin (`ctx.plugin.dataDir`); faellt beim Entfernen weg.
fn data_dir(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("plugin-data").join(id))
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
fn read_manifest(dir: &Path) -> Result<(String, String), String> {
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
    if let Some(m) = main.and_then(|m| std::fs::metadata(within(&dir.to_string_lossy(), &m).ok()?).ok()) {
        feed(&m.len().to_le_bytes());
        feed(&m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis()).to_le_bytes());
    }
    format!("{:08x}", h as u32)
}

fn scan(app: &AppHandle, dir: &Path) -> Vec<PluginFile> {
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

/// Kopiert einen Ordner ohne Symlinks/Junctions und ohne `.git`; begrenzt Tiefe und Gesamtgroesse.
fn copy_tree(src: &Path, dst: &Path, depth: usize, left: &mut u64, files: &mut usize) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| tr!("Ordner nicht anlegbar: {e}", "Cannot create folder: {e}"))?;
    for e in std::fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        // DirEntry::file_type folgt keinem Symlink.
        let Ok(ft) = e.file_type() else { continue };
        let name = e.file_name();
        if ft.is_symlink() || name.eq_ignore_ascii_case(".git") {
            continue;
        }
        if ft.is_dir() {
            if depth >= MAX_DEPTH {
                return Err(tr!("Ordner ist zu tief verschachtelt", "Folder is nested too deeply"));
            }
            copy_tree(&e.path(), &dst.join(&name), depth + 1, left, files)?;
        } else if ft.is_file() {
            *files += 1;
            if *files > MAX_FILES {
                return Err(tr!("Ordner enthält mehr als 10000 Dateien", "Folder contains more than 10000 files"));
            }
            let len = e.metadata().map_err(|e| e.to_string())?.len();
            *left = left.checked_sub(len).ok_or_else(|| tr!("Ordner ist größer als 64 MiB", "Folder is larger than 64 MiB"))?;
            std::fs::copy(e.path(), dst.join(&name)).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Plugin aus einem Ordner installieren (oder aktualisieren): prueft das Manifest, kopiert nach `plugins/<id>/`. Liefert die id.
#[tauri::command]
pub async fn app_plugin_install(app: AppHandle, src: String) -> Result<String, String> {
    let (root, data) = (root(&app)?, app.path().app_data_dir().map_err(|e| e.to_string())?.join("plugin-data"));
    blocking(move || {
        let src = Path::new(&src).canonicalize().map_err(|e| tr!("Ordner nicht gefunden: {e}", "Folder not found: {e}"))?;
        let (_, id) = read_manifest(&src)?;
        std::fs::create_dir_all(&root).map_err(|e| tr!("Ordner nicht anlegbar: {e}", "Cannot create folder: {e}"))?;
        let (dst, stage) = (root.join(&id), root.join(format!(".install-{id}")));
        // Quelle im Erweiterungsordner oder dieser in der Quelle: Kopieren in sich selbst.
        let rootc = root.canonicalize().unwrap_or(root.clone());
        if src.starts_with(&rootc) || rootc.starts_with(&src) {
            return Err(tr!("Quelle und Erweiterungsordner dürfen sich nicht überschneiden", "Source and extension folder must not overlap"));
        }
        let _ = std::fs::remove_dir_all(&stage);
        let (mut left, mut files) = (MAX_BYTES, 0);
        let staged = copy_tree(&src, &stage, 0, &mut left, &mut files).and_then(|()| {
            if !stage.join("manifest.json").is_file() {
                return Err(tr!("manifest.json fehlt nach dem Kopieren", "manifest.json is missing after copying"));
            }
            let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
            std::fs::write(stage.join(STAMP), ms.to_string()).map_err(|e| e.to_string())
        });
        if let Err(e) = staged {
            let _ = std::fs::remove_dir_all(&stage);
            return Err(e);
        }
        // Atomar austauschen: altes Plugin beiseite, neues an die Stelle; scheitert das, kommt das alte zurueck.
        let old = root.join(format!(".old-{id}"));
        let _ = std::fs::remove_dir_all(&old);
        let had = dst.exists();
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
        std::fs::create_dir_all(data.join(&id)).map_err(|e| tr!("Ordner nicht anlegbar: {e}", "Cannot create folder: {e}"))?;
        Ok(id)
    })
    .await
}

#[tauri::command]
pub async fn app_plugin_remove(app: AppHandle, id: String) -> Result<(), String> {
    if !valid_id(&id) {
        return Err(tr!("Ungültige id", "Invalid id"));
    }
    let (dir, data) = (root(&app)?.join(&id), data_dir(&app, &id)?);
    blocking(move || {
        for d in [dir, data] {
            if d.exists() {
                std::fs::remove_dir_all(&d).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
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
    let file = within(&dir.to_string_lossy(), rest).map_err(|_| StatusCode::FORBIDDEN)?;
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
    let Ok(root) = root(app) else { return responder.respond(status(StatusCode::INTERNAL_SERVER_ERROR)) };
    tauri::async_runtime::spawn_blocking(move || responder.respond(respond(&root, &req)));
}

#[cfg(test)]
mod tests {
    use super::*;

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
