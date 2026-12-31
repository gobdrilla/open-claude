//! VSIX-Import: aus einer VS-Code-Extension (Datei oder open-vsx.org) nur die deklarativen Sprachteile uebernehmen und als
//! gewoehnliche Erweiterung ueber plugins::install_dir ablegen. Ihr Code wird nie gelesen, geschrieben oder ausgefuehrt.
//!
//! Vertrauensgrenze: das Archiv ist fremde Eingabe. Es wird im Speicher gehalten (begrenzt) und vollstaendig geprueft, bevor
//! irgendetwas geschrieben wird; geschrieben wird nur unter eigenen Namen (`syntaxes/0.json`, ...), nie unter Namen aus dem
//! Archiv. Das Manifest erzeugt Rust selbst: nie `main`, `permissions` oder `mcpTools`.

use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read};
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::AppHandle;

use crate::git::{blocking, device};
use crate::plugin_proc::guard;
use crate::plugin_proc::hidden;
use crate::plugins::{install_dir, Origin};

const HOME: &str = "https://open-vsx.org";
/// open-vsx.org leitet Downloads auf das CDN der Eclipse Foundation um; andere Ziele werden nicht verfolgt.
const HOSTS: [&str; 2] = ["open-vsx.org", "openvsx.eclipsecontent.org"];
const MAX_ARCHIVE: usize = 32 * 1024 * 1024;
const MAX_ENTRIES: usize = 5000;
const MAX_TOTAL: u64 = 256 * 1024 * 1024;
const MAX_FILE: u64 = 8 * 1024 * 1024;
const MAX_PACKAGE: u64 = 1024 * 1024;
const MAX_OUT: u64 = 32 * 1024 * 1024;
/// Ab 1 MiB darf eine Datei hoechstens so stark schrumpfen (Grammatiken: etwa 10 bis 30).
const MAX_RATIO: u64 = 200;
const MAX_DEPTH: usize = 32;
const MAX_ITEMS: usize = 50;
/// IDs der mitgelieferten Erweiterungen: ein Import darunter waere nie nutzbar.
const BUILTIN: [&str; 3] = ["jira", "extras", "lsp"];
const OPEN: [&str; 25] = [
    "MIT", "MIT-0", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "ISC", "MPL-2.0", "EPL-1.0", "EPL-2.0", "GPL-2.0", "GPL-2.0-only",
    "GPL-2.0-or-later", "GPL-3.0", "GPL-3.0-only", "GPL-3.0-or-later", "LGPL-3.0", "LGPL-3.0-only", "LGPL-3.0-or-later", "AGPL-3.0", "Unlicense",
    "CC0-1.0", "Zlib", "Artistic-2.0", "BlueOak-1.0.0",
];

fn bad(what: &str) -> String {
    tr!("Archiv abgelehnt: {what}", "Archive rejected: {what}")
}

// ---------- Archiv ----------

/// Name eines Archiveintrags: relativ, ohne Laufwerk, `..`, Backslash, Steuerzeichen, Windows-Geraetenamen oder Punkt am Ende.
fn check_name(raw: &[u8]) -> Result<String, String> {
    let name = std::str::from_utf8(raw).map_err(|_| bad(&tr!("Dateiname ist kein UTF-8", "file name is not UTF-8")))?;
    let shown = crate::plugin_proc::shown(name, 120);
    let path = name.strip_suffix('/').unwrap_or(name);
    let ok = !path.is_empty()
        && name.len() <= 260
        && !name.chars().any(|c| hidden(c) || matches!(c, '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*'))
        && path.split('/').count() <= MAX_DEPTH
        && path.split('/').all(|s| !s.is_empty() && !s.ends_with(['.', ' ']) && !device(s));
    if ok {
        Ok(name.to_string())
    } else {
        Err(bad(&tr!("unzulässiger Pfad „{shown}“", "path not allowed “{shown}”")))
    }
}

/// Zahl der Eintraege laut Ende des Zentralverzeichnisses: die zip-Bibliothek legt gleiche Namen still zusammen.
fn declared_entries(bytes: &[u8]) -> Option<usize> {
    let from = bytes.len().saturating_sub(65_557);
    let at = bytes[from..].windows(4).rposition(|w| w == b"PK\x05\x06")? + from;
    Some(u16::from_le_bytes(bytes.get(at + 10..at + 12)?.try_into().ok()?) as usize)
}

struct Archive<'a> {
    zip: zip::ZipArchive<Cursor<&'a [u8]>>,
    /// Name -> (Index, angegebene Groesse).
    files: HashMap<String, (usize, u64)>,
}

impl<'a> Archive<'a> {
    /// Alle Eintraege pruefen, auch die nie gelesenen.
    fn open(bytes: &'a [u8]) -> Result<Self, String> {
        let broken = |e: &dyn std::fmt::Display| bad(&tr!("kein gültiges Zip ({e})", "not a valid zip ({e})"));
        let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| broken(&e))?;
        let count = declared_entries(bytes).ok_or_else(|| broken(&"EOCD"))?;
        if count > MAX_ENTRIES || zip.len() > MAX_ENTRIES {
            return Err(bad(&tr!("zu viele Einträge", "too many entries")));
        }
        if count != zip.len() {
            return Err(bad(&tr!("doppelte Dateinamen", "duplicate file names")));
        }
        let (mut files, mut seen, mut total) = (HashMap::new(), HashSet::new(), 0u64);
        for i in 0..zip.len() {
            let f = zip.by_index_raw(i).map_err(|e| broken(&e))?;
            let name = check_name(f.name_raw())?;
            if f.encrypted() {
                return Err(bad(&tr!("verschlüsselte Datei", "encrypted file")));
            }
            if f.unix_mode().is_some_and(|m| m & 0o170_000 == 0o120_000) {
                return Err(bad(&tr!("symbolischer Link", "symbolic link")));
            }
            if !seen.insert(name.trim_end_matches('/').to_lowercase()) {
                return Err(bad(&tr!("Namen, die sich nur in Groß-/Kleinschreibung unterscheiden", "names that differ only in case")));
            }
            total = total.saturating_add(f.size());
            if total > MAX_TOTAL {
                return Err(bad(&tr!("entpackt zu groß", "too large when unpacked")));
            }
            if f.size() > 1024 * 1024 && f.size() / f.compressed_size().max(1) > MAX_RATIO {
                return Err(bad(&tr!("verdächtige Kompression (Zip-Bombe)", "suspicious compression (zip bomb)")));
            }
            if !name.ends_with('/') {
                files.insert(name, (i, f.size()));
            }
        }
        Ok(Archive { zip, files })
    }

    /// Eine Datei mit harter Grenze lesen; die angegebene Groesse muss stimmen.
    fn read(&mut self, name: &str, max: u64) -> Result<Vec<u8>, String> {
        let shown = crate::plugin_proc::shown(name, 120);
        let &(i, size) = self.files.get(name).ok_or_else(|| tr!("Datei fehlt im Archiv: {shown}", "File missing in the archive: {shown}"))?;
        if size > max {
            return Err(bad(&tr!("{shown} ist zu groß", "{shown} is too large")));
        }
        let broken = |e: &dyn std::fmt::Display| bad(&format!("{shown}: {e}"));
        let mut out = Vec::new();
        self.zip.by_index(i).map_err(|e| broken(&e))?.take(max + 1).read_to_end(&mut out).map_err(|e| broken(&e))?;
        if out.len() as u64 != size {
            return Err(bad(&tr!("{shown}: Größe stimmt nicht mit der Angabe überein", "{shown}: size differs from the declared size")));
        }
        Ok(out)
    }
}

/// Pfad aus package.json ("./syntaxes/x.json") -> Archivname unter extension/.
fn member(rel: &str) -> Option<String> {
    let parts: Vec<&str> = rel.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
    (!parts.is_empty() && !parts.contains(&"..") && !rel.contains('\\')).then(|| format!("extension/{}", parts.join("/")))
}

/// Was geschrieben wird. Mehrfach genannte Dateien nur einmal, die Gesamtgroesse wird nach jeder geprueft.
#[derive(Default)]
struct Out {
    files: Vec<(String, Vec<u8>)>,
    copied: HashMap<(&'static str, String), String>,
    size: u64,
}

impl Out {
    /// Eine Archivdatei unter eigenem Namen in `dir` uebernehmen; liefert den Namen.
    fn copy(&mut self, a: &mut Archive, dir: &'static str, source: String, max: u64) -> Result<String, String> {
        if let Some(target) = self.copied.get(&(dir, source.clone())) {
            return Ok(target.clone());
        }
        let data = a.read(&source, max)?;
        self.size += data.len() as u64;
        if self.size > MAX_OUT {
            return Err(bad(&tr!("Grammatiken zusammen zu groß", "grammars too large in total")));
        }
        let plist = dir == "syntaxes" && data.iter().find(|b| !b.is_ascii_whitespace() && !matches!(b, 0xef | 0xbb | 0xbf)) == Some(&b'<');
        let target = format!("{dir}/{}.{}", self.files.len(), if plist { "plist" } else { "json" });
        self.files.push((target.clone(), data));
        self.copied.insert((dir, source), target.clone());
        Ok(target)
    }
}

// ---------- Paket ----------

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    token: u64,
    name: String,
    version: String,
    publisher: String,
    license: String,
    license_text: String,
    /// "" | "missing" | "unknown".
    license_problem: &'static str,
    languages: Vec<String>,
    grammars: usize,
    ignored: Vec<String>,
}

#[derive(Debug)]
struct Package {
    preview: Preview,
    /// "<publisher>.<name>"
    id: String,
    /// (eigener Pfad im Erweiterungsordner, Inhalt), samt manifest.json.
    files: Vec<(String, Vec<u8>)>,
}

/// Fremder Text fuer Anzeige und Manifest: versteckte Zeichen raus, gekuerzt (nach UTF-16 wie das Frontend zaehlt).
fn clean(s: &str, max: usize) -> String {
    let mut len = 0;
    s.chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| !hidden(*c))
        .take_while(|c| {
            len += c.len_utf16();
            len <= max
        })
        .collect::<String>()
        .trim()
        .to_string()
}

/// kebab-case fuer IDs: beginnt mit Buchstaben, hoechstens `max` Zeichen.
fn kebab(s: &str, max: usize) -> String {
    let mapped: String = s.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' }).collect();
    let mut out: String = mapped.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-");
    if !out.starts_with(|c: char| c.is_ascii_lowercase()) {
        out.insert(0, 'x');
    }
    out.truncate(max);
    out.trim_end_matches('-').to_string()
}

/// ID der Erweiterung aus dem Namen der Extension (gueltig nach plugins::valid_id). Gekuerzte Namen bekommen einen Rest aus
/// "publisher.name" (FNV-1a, bleibt ueber Versionen gleich), sonst faenden sich "…-a" und "…-b" unter einer ID.
fn ext_id(publisher: &str, name: &str) -> String {
    if kebab(name, usize::MAX).len() > 16 {
        let hash = format!("{publisher}.{name}").to_lowercase().bytes().fold(0x811c_9dc5u32, |h, b| (h ^ u32::from(b)).wrapping_mul(0x0100_0193));
        return format!("{}-{:04x}", kebab(name, 11), hash & 0xffff);
    }
    let id = kebab(name, 16);
    if BUILTIN.contains(&id.as_str()) || device(&id) { format!("{}-x", kebab(name, 14)) } else { id }
}

fn scope_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 100 && s.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'-')))
}

/// Bekannte freie Lizenz? Zuerst die SPDX-Angabe, ohne sie (oder "SEE LICENSE IN ...") der Kopf des Lizenztexts.
fn license_problem(spdx: &str, text: &str) -> &'static str {
    let spdx = spdx.trim();
    if !spdx.is_empty() && !spdx.to_ascii_uppercase().starts_with("SEE LICENSE") {
        let mut ids = spdx.split(|c: char| c.is_whitespace() || c == '(' || c == ')').filter(|s| !matches!(*s, "" | "OR" | "AND" | "WITH")).peekable();
        return if ids.peek().is_some() && ids.all(|i| OPEN.contains(&i.trim_end_matches('+'))) { "" } else { "unknown" };
    }
    if text.trim().is_empty() {
        return "missing";
    }
    let head: String = text.chars().take(600).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let known = [
        "mit license",
        "permission is hereby granted, free of charge",
        "apache license",
        "redistribution and use in source and binary forms",
        "mozilla public license",
        "gnu general public license",
        "gnu lesser general public license",
        "this is free and unencumbered software",
    ];
    if known.iter().any(|k| head.contains(k)) { "" } else { "unknown" }
}

/// Archiv pruefen und alles bauen, was geschrieben wuerde. Schreibt selbst nichts.
fn package(bytes: &[u8]) -> Result<Package, String> {
    let mut a = Archive::open(bytes)?;
    let json_of = |b: Vec<u8>, name: &str| -> Result<Value, String> {
        serde_json::from_slice(b.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&b)).map_err(|e| tr!("{name} ist kein gültiges JSON: {e}", "{name} is not valid JSON: {e}"))
    };
    let pkg = json_of(a.read("extension/package.json", MAX_PACKAGE)?, "package.json")?;
    let nls = a.read("extension/package.nls.json", MAX_PACKAGE).ok().and_then(|b| json_of(b, "package.nls.json").ok()).unwrap_or_default();
    // "%schluessel%" steht in package.nls.json.
    let text = |v: &Value| -> String {
        let s = v.as_str().unwrap_or_default();
        match s.strip_prefix('%').and_then(|k| k.strip_suffix('%')) {
            Some(k) => nls[k].as_str().or_else(|| nls[k]["message"].as_str()).unwrap_or(k).to_string(),
            None => s.to_string(),
        }
    };
    let part = |k: &str| -> Result<String, String> {
        let s = pkg[k].as_str().unwrap_or_default();
        let ok = !s.is_empty() && s.len() <= 100 && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
        if ok { Ok(s.to_string()) } else { Err(tr!("package.json: {k} fehlt oder ist ungültig", "package.json: {k} is missing or invalid")) }
    };
    let (publisher, name, version) = (part("publisher")?, part("name")?, pkg["version"].as_str().unwrap_or_default().to_string());
    let full = Some(clean(&text(&pkg["displayName"]), 200)).filter(|s| !s.is_empty()).unwrap_or_else(|| clean(&name, 200));
    // Die App zeigt hoechstens 32 Zeichen.
    let title = if full.encode_utf16().count() > 32 { format!("{}…", clean(&full, 31)) } else { full };

    let mut out = Out::default();
    let mut ignored: Vec<String> = Vec::new();

    // Grammatiken: scopeName -> eigener Pfad; alle gelten fuer include als eingebettet.
    let list = |k: &str| pkg["contributes"][k].as_array().cloned().unwrap_or_default();
    let (mut grammars, mut by_language) = (Map::new(), HashMap::new());
    for g in list("grammars").iter().take(MAX_ITEMS) {
        let (Some(scope), Some(source)) = (g["scopeName"].as_str().filter(|s| scope_ok(s)), g["path"].as_str().and_then(member)) else {
            ignored.push(tr!("fehlerhafte Grammatik", "invalid grammar"));
            continue;
        };
        if g["injectTo"].is_array() {
            ignored.push(tr!("Einschub-Grammatik {scope}", "injection grammar {scope}"));
            continue;
        }
        let target = out.copy(&mut a, "syntaxes", source, MAX_FILE)?;
        grammars.insert(scope.to_string(), Value::String(target));
        if let Some(language) = g["language"].as_str() {
            by_language.entry(language.to_string()).or_insert_with(|| scope.to_string());
        }
    }

    let (mut languages, mut shown, mut ids) = (Vec::new(), Vec::new(), HashSet::new());
    let mut used = HashSet::new();
    for l in list("languages").iter().take(MAX_ITEMS) {
        let Some(vs_id) = l["id"].as_str() else { continue };
        let strings = |k: &str| l[k].as_array().into_iter().flatten().filter_map(Value::as_str);
        let mut extensions: Vec<String> = strings("extensions").filter(|e| e.len() > 1 && e.len() <= 40 && e.starts_with('.') && !e.contains(['/', '\\'])).map(str::to_lowercase).collect();
        extensions.dedup();
        let filenames: Vec<String> = strings("filenames").filter(|f| !f.is_empty() && f.len() <= 80 && !f.contains(['/', '\\'])).map(String::from).collect();
        let id = kebab(vs_id, 32);
        let mut alias = clean(&text(&l["aliases"][0]), 40);
        if alias.is_empty() {
            alias = clean(vs_id, 40);
        }
        if l["filenamePatterns"].is_array() {
            ignored.push(tr!("Dateimuster für {alias}", "file patterns for {alias}"));
        }
        if l["firstLine"].is_string() {
            ignored.push(tr!("Erkennung an der ersten Zeile für {alias}", "first line detection for {alias}"));
        }
        // Ohne Dateizuordnung nur zum Einbetten da (z. B. Markdown-Einschub).
        if (extensions.is_empty() && filenames.is_empty()) || id.is_empty() || !ids.insert(id.clone()) {
            continue;
        }
        let mut decl = json!({ "id": id, "title": alias, "extensions": extensions, "filenames": filenames });
        if let Some(scope) = by_language.get(vs_id) {
            let mut embedded = grammars.clone();
            let path = embedded.remove(scope).unwrap_or_default();
            used.insert(scope.clone());
            decl["grammar"] = json!({ "path": path, "scopeName": scope, "embedded": embedded });
        }
        if let Some(source) = l["configuration"].as_str().and_then(member) {
            if a.files.contains_key(&source) {
                decl["configuration"] = out.copy(&mut a, "language", source, MAX_PACKAGE)?.into();
            }
        }
        if decl["grammar"].is_null() && decl["configuration"].is_null() {
            continue;
        }
        let ends: Vec<&str> = extensions.iter().chain(&filenames).map(String::as_str).take(12).collect();
        shown.push(format!("{alias} ({})", clean(&ends.join(" "), 200)));
        languages.push(decl);
    }
    if languages.is_empty() {
        return Err(tr!("Keine Sprachen mit Grammatik oder Konfiguration in dieser Extension", "No languages with a grammar or configuration in this extension"));
    }
    if grammars.keys().any(|s| !used.contains(s)) {
        ignored.push(tr!("Grammatiken ohne eigene Sprache (nur eingebettet)", "grammars without a language (embedded only)"));
    }

    // Lizenz: SPDX-Angabe und/oder Datei.
    let spdx = clean(pkg["license"].as_str().unwrap_or_default(), 100);
    // Manche schreiben statt einer SPDX-ID den Dateinamen, mit oder ohne "SEE LICENSE IN".
    let reference = if spdx.to_ascii_uppercase().starts_with("SEE LICENSE IN ") { &spdx[15..] } else { &spdx };
    let named = member(reference.trim()).filter(|n| a.files.contains_key(n));
    let stated = if named.is_some() { String::new() } else { spdx.clone() };
    let mut candidates: Vec<String> = a
        .files
        .keys()
        .filter(|n| {
            n.strip_prefix("extension/").is_some_and(|f| {
                let f = f.to_ascii_lowercase();
                !f.contains('/') && (f.starts_with("license") || f.starts_with("licence") || f.starts_with("copying"))
            })
        })
        .cloned()
        .collect();
    candidates.sort();
    let mut license_text = String::new();
    if let Some(file) = named.or_else(|| candidates.into_iter().next()) {
        let data = a.read(&file, MAX_PACKAGE)?;
        license_text = String::from_utf8_lossy(&data).into_owned();
        out.files.push(("LICENSE.txt".into(), data));
    }

    if pkg["main"].is_string() || pkg["browser"].is_string() {
        ignored.insert(0, tr!("Programmcode (JavaScript)", "program code (JavaScript)"));
    }
    if let Some(c) = pkg["contributes"].as_object() {
        ignored.extend(c.keys().filter(|k| !matches!(k.as_str(), "languages" | "grammars")).take(20).map(|k| clean(k, 40)));
    }

    let mut manifest = json!({
        "manifestVersion": 2,
        "id": ext_id(&publisher, &name),
        "name": title,
        "version": version,
        "author": clean(&publisher, 100),
        "engines": { "atelier": "^2.0.0" },
        "contributes": { "languages": languages },
    });
    let description = clean(&text(&pkg["description"]), 200);
    if !description.is_empty() {
        manifest["description"] = description.into();
    }
    crate::plugins::check_manifest(&manifest)?;
    out.files.push(("manifest.json".into(), serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?));

    let preview = Preview {
        token: 0,
        license_problem: license_problem(&stated, &license_text),
        license_text: license_text.chars().filter(|c| matches!(c, '\n' | '\t') || !hidden(*c)).take(20_000).collect(),
        name: title,
        version,
        publisher: publisher.clone(),
        license: spdx,
        languages: shown,
        grammars: grammars.len(),
        ignored,
    };
    Ok(Package { preview, id: format!("{publisher}.{name}"), files: out.files })
}

// ---------- Quelle ----------

#[derive(Debug, PartialEq)]
enum Source {
    File(String),
    Remote { namespace: String, name: String, version: Option<String> },
}

/// Lokale .vsix-Datei, "publisher.name[@version]" oder eine Adresse von open-vsx.org.
fn parse_source(s: &str) -> Result<Source, String> {
    let wrong = || tr!("Gib eine ID wie publisher.name, eine Adresse von open-vsx.org oder eine .vsix-Datei an", "Enter an ID like publisher.name, an open-vsx.org address or a .vsix file");
    if Path::new(s).is_absolute() {
        let ok = crate::files::local_disk(s) && s.to_ascii_lowercase().ends_with(".vsix");
        return if ok { Ok(Source::File(s.to_string())) } else { Err(wrong()) };
    }
    let part = |p: &str| {
        let ok = p.len() <= 100 && p.starts_with(|c: char| c.is_ascii_alphanumeric()) && !p.contains("..") && p.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'+'));
        if ok { Ok(p.to_string()) } else { Err(wrong()) }
    };
    let (namespace, name, version) = if let Some(rest) = s.strip_prefix(HOME) {
        let rest = rest.split(['?', '#']).next().unwrap_or_default();
        let parts: Vec<&str> = rest.split('/').filter(|p| !p.is_empty()).collect();
        match parts.as_slice() {
            ["extension" | "api", namespace, name, more @ ..] => (*namespace, *name, more.first().copied()),
            _ => return Err(wrong()),
        }
    } else {
        let (id, version) = s.split_once('@').map_or((s, None), |(i, v)| (i, Some(v)));
        let (namespace, name) = id.split_once('.').ok_or_else(wrong)?;
        (namespace, name, version)
    };
    Ok(Source::Remote { namespace: part(namespace)?, name: part(name)?, version: version.map(part).transpose()? })
}

// ---------- Download ----------

/// Adresse von open-vsx.org; im Debug-Build auf einen Testserver umlenkbar (OCUI_OPENVSX=http://127.0.0.1:port).
fn base() -> String {
    let own = if cfg!(debug_assertions) { std::env::var("OCUI_OPENVSX").ok() } else { None };
    own.unwrap_or_else(|| HOME.to_string())
}

fn allowed(u: &reqwest::Url) -> bool {
    let test = cfg!(debug_assertions) && base() != HOME && u.as_str().starts_with(&format!("{}/", base()));
    test || (u.scheme() == "https" && u.port().is_none() && u.host_str().is_some_and(|h| HOSTS.contains(&h)))
}

fn net_error(e: reqwest::Error) -> String {
    let detail = format!("{e:?}");
    // SChannel meldet Zertifikatsfehler mit SEC_E_/CERT_E_-Codes, der Text ist je nach Windows-Sprache anders.
    if ["certificate", "Certificate", "-2146893", "-2146762", "Tls", "Ssl"].iter().any(|k| detail.contains(k)) {
        return tr!(
            "Keine sichere Verbindung zu open-vsx.org (TLS). In Firmennetzen fehlt oft das Zertifikat des Proxys in Windows. Alternative: die .vsix im Browser laden und als Datei wählen.",
            "No secure connection to open-vsx.org (TLS). In company networks the proxy certificate is often missing in Windows. Alternative: download the .vsix in a browser and choose it as a file."
        );
    }
    if e.is_timeout() {
        return tr!("open-vsx.org antwortet nicht (Zeitüberschreitung)", "open-vsx.org does not answer (timeout)");
    }
    if e.is_redirect() {
        return tr!("Umleitung auf eine fremde Adresse abgelehnt", "Redirect to a foreign address rejected");
    }
    tr!("open-vsx.org nicht erreichbar (offline?)", "Cannot reach open-vsx.org (offline?)")
}

async fn get(client: &reqwest::Client, url: &str, max: usize) -> Result<Vec<u8>, String> {
    let url = reqwest::Url::parse(url).ok().filter(allowed).ok_or_else(|| tr!("Download-Adresse liegt nicht bei open-vsx.org", "Download address is not at open-vsx.org"))?;
    let mut res = client.get(url).send().await.map_err(net_error)?;
    let status = res.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Err(tr!("Auf open-vsx.org nicht gefunden", "Not found on open-vsx.org"));
    }
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        let wait = res.headers().get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u32>().ok());
        let wait = wait.map(|s| tr!(" (in {s} s erneut versuchen)", " (try again in {s} s)")).unwrap_or_default();
        return Err(tr!("Rate-Limit von open-vsx.org erreicht{wait}", "open-vsx.org rate limit reached{wait}"));
    }
    if !status.is_success() {
        let code = status.as_u16();
        return Err(tr!("open-vsx.org meldet Fehler {code}", "open-vsx.org returned error {code}"));
    }
    let large = || {
        let mib = max / 1024 / 1024;
        tr!("Download ist größer als {mib} MiB", "Download is larger than {mib} MiB")
    };
    if res.content_length().is_some_and(|n| n > max as u64) {
        return Err(large());
    }
    let mut out = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(net_error)? {
        if out.len() + chunk.len() > max {
            return Err(large());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

async fn download(namespace: &str, name: &str, version: Option<&str>) -> Result<Vec<u8>, String> {
    let client = reqwest::Client::builder()
        .user_agent("ocui")
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::custom(|a| if a.previous().len() < 5 && allowed(a.url()) { a.follow() } else { a.error("redirect") }))
        .build()
        .map_err(|e| e.to_string())?;
    let version = version.map(|v| format!("/{v}")).unwrap_or_default();
    let meta = get(&client, &format!("{}/api/{namespace}/{name}{version}", base()), MAX_PACKAGE as usize).await?;
    let meta: Value = serde_json::from_slice(&meta).map_err(|_| tr!("Unerwartete Antwort von open-vsx.org", "Unexpected answer from open-vsx.org"))?;
    let url = meta["files"]["download"].as_str().ok_or_else(|| tr!("Zu dieser Extension gibt es keinen Download", "There is no download for this extension"))?;
    get(&client, url, MAX_ARCHIVE).await
}

// ---------- Commands ----------

/// Das zuletzt gezeigte Paket: installiert wird genau, was in der Vorschau stand.
static PENDING: LazyLock<Mutex<Option<(Package, String)>>> = LazyLock::new(Default::default);

#[tauri::command]
pub async fn app_vsix_inspect(source: String) -> Result<Preview, String> {
    let (bytes, shown) = match parse_source(source.trim())? {
        Source::File(path) => {
            blocking(move || {
                let mut out = Vec::new();
                let f = std::fs::File::open(&path).map_err(|e| tr!("Datei nicht lesbar: {e}", "File not readable: {e}"))?;
                f.take(MAX_ARCHIVE as u64 + 1).read_to_end(&mut out).map_err(|e| e.to_string())?;
                if out.len() > MAX_ARCHIVE {
                    return Err(tr!("Datei ist größer als 32 MiB", "File is larger than 32 MiB"));
                }
                Ok((out, crate::plugin_proc::shown(&path, 500)))
            })
            .await?
        }
        Source::Remote { namespace, name, version } => (download(&namespace, &name, version.as_deref()).await?, "open-vsx.org".to_string()),
    };
    blocking(move || {
        let mut p = package(&bytes)?;
        let mut token = [0u8; 4];
        getrandom::fill(&mut token).map_err(|e| e.to_string())?;
        p.preview.token = u32::from_le_bytes(token).into();
        let preview = p.preview.clone();
        let from = format!("{shown}: {} {}", p.id, p.preview.version);
        *guard(&PENDING) = Some((p, from));
        Ok(preview)
    })
    .await
}

/// Die gepruefte Vorschau als Erweiterung ablegen. Liefert die id, None bei Abbruch.
#[tauri::command]
pub async fn app_vsix_install(app: AppHandle, token: u64) -> Result<Option<String>, String> {
    blocking(move || {
        let (p, shown) = guard(&PENDING).take_if(|(p, _)| p.preview.token == token).ok_or_else(|| tr!("Die Vorschau ist abgelaufen, bitte erneut laden", "The preview has expired, please load it again"))?;
        let stage = std::env::temp_dir().join(format!("ocui-vsix-{}-{token}", std::process::id()));
        let result = write_package(&stage, &p).and_then(|()| {
            let origin = Origin { source: Some(format!("vsix:{}@{}", p.id, p.preview.version)), shown: Some(shown), ..Origin::default() };
            install_dir(&app, &stage.to_string_lossy(), origin)
        });
        let _ = crate::plugins::remove_retry(&stage);
        result
    })
    .await
}

fn write_package(stage: &Path, p: &Package) -> Result<(), String> {
    // create_dir (nicht _all): ein schon vorhandener Ordner gehoert nicht uns.
    std::fs::create_dir(stage).map_err(|e| e.to_string())?;
    for (rel, data) in &p.files {
        let f = stage.join(rel);
        if let Some(d) = f.parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        std::fs::write(f, data).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (n, d) in entries {
            w.start_file(*n, SimpleFileOptions::default()).unwrap();
            w.write_all(d).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    fn rejected(bytes: &[u8]) -> String {
        Archive::open(bytes).map(|_| ()).unwrap_err()
    }

    /// Alle Vorkommen eines Namens in den Kopfdaten ersetzen (gleiche Laenge): Archive, die kein Schreiber erzeugt.
    fn renamed(mut bytes: Vec<u8>, from: &str, to: &str) -> Vec<u8> {
        for i in 0..bytes.len() - from.len() {
            if &bytes[i..i + from.len()] == from.as_bytes() {
                bytes[i..i + from.len()].copy_from_slice(to.as_bytes());
            }
        }
        bytes
    }

    #[test]
    fn namen() {
        for ok in ["extension/a.json", "[Content_Types].xml", "extension/", "a/b c/ä.json"] {
            assert!(check_name(ok.as_bytes()).is_ok(), "{ok}");
        }
        let deep = "a/".repeat(33) + "b";
        for no in ["", "/a", "../a", "a/../b", "a/./b", "a//b", "C:/a", "a\\b", "a/nul", "a/COM1.json", "a/b.", "a /b", "a\nb", "a:stream", &deep] {
            assert!(check_name(no.as_bytes()).is_err(), "{no}");
        }
        assert!(check_name(&[0xff]).is_err());
    }

    #[test]
    fn boesartige_archive() {
        assert!(Archive::open(&zip_of(&[("a", b"1")])).is_ok());
        assert!(rejected(b"kein zip").contains("Zip"));
        assert!(rejected(&zip_of(&[("../x", b"1")])).contains("Pfad"));
        assert!(rejected(&zip_of(&[("/etc/x", b"1")])).contains("Pfad"));
        assert!(rejected(&zip_of(&[("A.txt", b"1"), ("a.txt", b"2")])).contains("Kleinschreibung"));
        assert!(rejected(&renamed(zip_of(&[("a.txt", b"1"), ("b.txt", b"2")]), "b.txt", "a.txt")).contains("doppelt"));
        assert!(rejected(&zip_of(&[("big", &vec![0u8; 4 * 1024 * 1024])])).contains("Bombe"));
        let many: Vec<String> = (0..=MAX_ENTRIES).map(|i| i.to_string()).collect();
        let many: Vec<(&str, &[u8])> = many.iter().map(|n| (n.as_str(), b"".as_slice())).collect();
        assert!(rejected(&zip_of(&many)).contains("viele"));
        let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
        w.add_symlink("link", "target", SimpleFileOptions::default()).unwrap();
        assert!(rejected(&w.finish().unwrap().into_inner()).contains("Link"));
        // Angegebene Groesse kleiner als der Inhalt (im Zentralverzeichnis gefaelscht).
        let mut lie = zip_of(&[("a", b"hallo welt")]);
        let central = lie.windows(4).position(|w| w == b"PK\x01\x02").unwrap();
        lie[central + 24..central + 28].copy_from_slice(&3u32.to_le_bytes());
        assert!(Archive::open(&lie).unwrap().read("a", 100).is_err());
        assert!(Archive::open(&zip_of(&[("a", b"hallo")])).unwrap().read("a", 3).is_err());
    }

    #[test]
    fn paket() {
        let pkg = br#"{"publisher":"ev.il","name":"Nix IDE","version":"1.0.0"}"#;
        assert!(package(&zip_of(&[("extension/package.json", pkg)])).is_err());
        let pkg = br#"{"publisher":"p","name":"nix-ide","version":"1.0.0","main":"x.js","license":"MIT","displayName":"%n%",
            "contributes":{"commands":[],"languages":[{"id":"nix","extensions":[".nix"],"configuration":"./c.json"}],
            "grammars":[{"language":"nix","scopeName":"source.nix","path":"./s/n.json"},{"scopeName":"md.x","path":"./s/m.json","injectTo":["a"]}]}}"#;
        let p = package(&zip_of(&[
            ("extension/package.json", pkg),
            ("extension/package.nls.json", br#"{"n":"Nix"}"#),
            ("extension/s/n.json", b"{}"),
            ("extension/c.json", b"{}"),
            ("extension/x.js", b"evil()"),
        ]))
        .unwrap();
        assert_eq!((p.id.as_str(), p.preview.name.as_str(), p.preview.grammars), ("p.nix-ide", "Nix", 1));
        let names: Vec<&str> = p.files.iter().map(|f| f.0.as_str()).collect();
        assert_eq!(names, ["syntaxes/0.json", "language/1.json", "manifest.json"]);
        let m: Value = serde_json::from_slice(&p.files[2].1).unwrap();
        assert!(m.get("main").is_none() && m.get("permissions").is_none() && m["contributes"].get("mcpTools").is_none());
        assert_eq!(m["contributes"]["languages"][0]["grammar"]["path"], "syntaxes/0.json");
        assert!(p.preview.ignored.iter().any(|i| i == "commands"));
    }

    #[test]
    fn gesamtgroesse_und_doppelte_verweise() {
        let big = |seed: u32| {
            let mut x = seed;
            (0..7 * 1024 * 1024).map(|_| { x ^= x << 13; x ^= x >> 17; x ^= x << 5; b'a' + (x % 26) as u8 }).collect::<Vec<u8>>()
        };
        let pkg = |paths: &[String]| {
            let g: Vec<Value> = paths.iter().enumerate().map(|(i, p)| json!({"language": "a", "scopeName": format!("s.{i}"), "path": p})).collect();
            serde_json::to_vec(&json!({"publisher": "p", "name": "n", "version": "1.0.0", "contributes": {"grammars": g, "languages": [{"id": "a", "extensions": [".a"]}]}})).unwrap()
        };
        let one = big(1);
        let same = pkg(&vec!["g".to_string(); 50]);
        let p = package(&zip_of(&[("extension/package.json", &same), ("extension/g", &one)])).unwrap();
        assert_eq!(p.files.iter().filter(|f| f.0.starts_with("syntaxes/")).count(), 1);
        let names: Vec<String> = (0..5).map(|i| format!("g{i}")).collect();
        let many = pkg(&names);
        let data: Vec<(String, Vec<u8>)> = names.iter().enumerate().map(|(i, n)| (format!("extension/{n}"), big(i as u32 + 1))).collect();
        let mut entries: Vec<(&str, &[u8])> = vec![("extension/package.json", &many)];
        entries.extend(data.iter().map(|(n, d)| (n.as_str(), d.as_slice())));
        assert!(package(&zip_of(&entries)).unwrap_err().contains("zusammen"));
    }

    #[test]
    fn quellen_ids_lizenzen() {
        let remote = |n: &str, m: &str, v: Option<&str>| Source::Remote { namespace: n.into(), name: m.into(), version: v.map(String::from) };
        assert_eq!(parse_source("jnoortheen.nix-ide").unwrap(), remote("jnoortheen", "nix-ide", None));
        assert_eq!(parse_source("a.b@1.2.3").unwrap(), remote("a", "b", Some("1.2.3")));
        assert_eq!(parse_source("https://open-vsx.org/extension/a/b").unwrap(), remote("a", "b", None));
        assert_eq!(parse_source("https://open-vsx.org/api/a/b/1.0.0/file/a.b-1.0.0.vsix").unwrap(), remote("a", "b", Some("1.0.0")));
        for no in ["", "nurname", "a./b", "http://open-vsx.org/extension/a/b", "https://evil.example/extension/a/b", "https://open-vsx.org.evil.example/api/a/b", "https://open-vsx.org/extension/../b", "a.b@../x", "\\\\host\\share\\x.vsix"] {
            assert!(parse_source(no).is_err(), "{no}");
        }
        assert!(allowed(&"https://openvsx.eclipsecontent.org/x".parse().unwrap()));
        for no in ["http://open-vsx.org/x", "https://open-vsx.org:444/x", "https://evil.example/x"] {
            assert!(!allowed(&no.parse().unwrap()), "{no}");
        }
        assert_eq!(ext_id("p", "Nix IDE"), "nix-ide");
        assert_eq!(ext_id("p", "jira"), "jira-x");
        assert_eq!(ext_id("p", "con"), "con-x");
        let (a, b) = (ext_id("ms", "vscode-language-a"), ext_id("ms", "vscode-language-b"));
        assert!(a != b && a.starts_with("vscode-lang-") && a == ext_id("MS", "vscode-language-a"), "{a} {b}");
        for id in ["Nix IDE", "jira", "con", "1", "___", "1C_very.long-extension-name", "abcdefghij-klmnopqrst"] {
            assert!(crate::plugins::valid_id(&ext_id("p", id)), "{id}");
        }
        assert_eq!(license_problem("MIT", ""), "");
        assert_eq!(license_problem("(MIT OR Apache-2.0)", ""), "");
        assert_eq!(license_problem("", ""), "missing");
        assert_eq!(license_problem("UNLICENSED", ""), "unknown");
        assert_eq!(license_problem("", "MICROSOFT SOFTWARE LICENSE TERMS"), "unknown");
        assert_eq!(license_problem("SEE LICENSE IN LICENSE", "The MIT License (MIT)"), "");
        assert_eq!(license_problem("SEE LICENSE IN LICENSE", ""), "missing");
    }
}
