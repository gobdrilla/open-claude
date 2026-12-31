//! Prozesse fuer Plugins (`ctx.process`, Vertrag src/lib/plugins/atelier-editor.d.ts), Projektfreigaben und Protokoll je Plugin.
//!
//! Grenze (Modell A): Plugin-Code teilt sich den JS-Realm mit der App, die pluginId eines Aufrufs ist also nur eine Behauptung.
//! Rust prueft darum nur, was nicht aus JS kommt: das Manifest auf der Platte (`permissions.process`), die Freigabe in den
//! App-Daten (`plugin-grants.json`) und ob das Projekt einen offenen Editor hat (PreviewRoots). Fehlt die Freigabe, fragt Rust
//! nativ (der Dialog gehoert nicht zum WebView, seine Antwort kommt nicht per invoke). Das schuetzt vor versehentlicher Nutzung
//! und macht sichtbar, wer was startet (Protokoll); gegen ein boesartiges installiertes Plugin schuetzt es nicht, die Grenze
//! gegen fremden Code ist die Installation selbst (plugins::app_plugin_install fragt ebenfalls nativ).

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};

use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, State};

use crate::lsp::{guard, plain};
use crate::plugins::valid_id;

/// Nachrichten an das Plugin: stdout (Text-Stueck), JSON-RPC-Nachrichten eines Reads, stderr (ganze Zeilen), Ende.
#[derive(Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Msg {
    Out { d: String },
    Rpc { d: Vec<String> },
    Err { d: String },
    Exit { code: Option<i32> },
}

/// Hoechstens eine Nachricht je Millisekunde und Strom. Jede ist ein eval in der WebView; ohne Bremse staut eine Flut
/// (z. B. 50 MB stderr in kurzen Zeilen) zehntausende evals, die WebView haengt minutenlang. Die Bremse wirkt ueber die
/// Pipe auf das Programm zurueck; gelesen wird je Read gebuendelt, normale Ausgabe merkt davon nichts.
fn pace(last: &mut std::time::Instant) {
    let next = *last + std::time::Duration::from_millis(1);
    if let Some(wait) = next.checked_duration_since(std::time::Instant::now()) {
        std::thread::sleep(wait);
    }
    *last = std::time::Instant::now();
}

/// Windows: ein Job Object je Prozess. KILL_ON_JOB_CLOSE beendet beim Schliessen des Handles den ganzen Baum, auch Enkel,
/// deren Eltern schon weg sind (taskkill /T findet die nicht mehr), und auch beim Absturz der App (das System schliesst das Handle).
// shortcut: Kinder, die das Programm vor AssignProcessToJobObject startet (erste Millisekunden), sind nicht im Job;
// fuer ganz sicher CREATE_SUSPENDED + ResumeThread, dafuer reicht std::process nicht.
#[cfg(windows)]
struct Job(windows::Win32::Foundation::HANDLE);

// Das Handle gehoert nur diesem Wert; Windows-Handles duerfen den Thread wechseln.
#[cfg(windows)]
unsafe impl Send for Job {}

#[cfg(windows)]
impl Job {
    fn new(child: &std::process::Child) -> Option<Job> {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        // SAFETY: Handles aus CreateJobObjectW bzw. vom lebenden Child; info lebt waehrend des Aufrufs.
        unsafe {
            let job = Job(CreateJobObjectW(None, windows::core::PCWSTR::null()).ok()?);
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let size = std::mem::size_of_val(&info) as u32;
            SetInformationJobObject(job.0, JobObjectExtendedLimitInformation, (&raw const info).cast(), size).ok()?;
            AssignProcessToJobObject(job.0, HANDLE(child.as_raw_handle())).ok()?;
            Some(job)
        }
    }
}

#[cfg(windows)]
impl Job {
    /// Alle Prozesse beenden und warten, bis keiner mehr lebt: erst dann sind ihre Dateien und Arbeitsordner frei.
    fn end_wait(self) {
        use windows::Win32::System::JobObjects::{JobObjectBasicAccountingInformation, QueryInformationJobObject, TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION};
        // SAFETY: eigenes Handle; info lebt waehrend der Aufrufe und hat die angegebene Groesse.
        unsafe {
            if TerminateJobObject(self.0, 1).is_err() {
                return;
            }
            for _ in 0..500 {
                let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
                let size = std::mem::size_of_val(&info) as u32;
                let asked = QueryInformationJobObject(Some(self.0), JobObjectBasicAccountingInformation, (&raw mut info).cast(), size, None);
                if asked.is_err() || info.ActiveProcesses == 0 {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
    }
}

#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        // Letztes Handle zu: alle Prozesse im Job enden.
        // SAFETY: eigenes Handle, nur hier geschlossen.
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

/// Ohne Job Objects: der Baum endet ueber die Prozessgruppe (kill_tree).
#[cfg(not(windows))]
struct Job;

#[cfg(not(windows))]
impl Job {
    fn new(_: &std::process::Child) -> Option<Job> {
        None
    }
    fn end_wait(self) {}
}

struct Proc {
    plugin: String,
    root: PathBuf,
    /// 0: Vorbehalt waehrend der Freigabefrage, noch kein Prozess.
    pid: u32,
    /// None schliesst stdin. Begrenzt (STDIN_QUEUE): liest das Programm nicht, waechst sonst der Speicher ohne Ende.
    tx: mpsc::SyncSender<Option<String>>,
    /// Bytes in der Warteschlange (STDIN_BYTES): 1024 grosse Nachrichten waeren sonst Gigabytes.
    queued: Arc<AtomicUsize>,
    /// Von uns beendet: Exit meldet dann null (Vertrag ProcessBase.exited).
    killed: Arc<AtomicBool>,
    job: Option<Job>,
}

impl Proc {
    /// Prozessbaum beenden: Windows ueber den Job (Drop schliesst ihn), sonst bzw. ohne Job per Prozess-ID.
    fn end(self) {
        self.killed.store(true, Ordering::Relaxed);
        if self.pid != 0 && self.job.is_none() {
            crate::kill_tree(self.pid);
        }
    }

    /// Wie `end`, kehrt aber erst zurueck, wenn der Baum weg ist.
    fn end_wait(mut self) {
        let job = self.job.take();
        self.killed.store(true, Ordering::Relaxed);
        match job {
            Some(job) => job.end_wait(),
            None => self.end(),
        }
    }
}

/// Prozesse nach id und die angemeldete Seite (siehe plugin_proc_page).
#[derive(Default)]
pub struct Procs(Mutex<HashMap<u64, Proc>>, Mutex<Option<String>>);

static NEXT: AtomicU64 = AtomicU64::new(1);

impl Procs {
    /// Passende Eintraege austragen; beenden muss der Aufrufer (kill_tree wartet auf taskkill).
    fn take(&self, f: impl Fn(u64, &Proc) -> bool) -> Vec<Proc> {
        let mut m = guard(&self.0);
        let ids: Vec<u64> = m.iter().filter(|(k, p)| f(**k, p)).map(|(k, _)| *k).collect();
        ids.iter().filter_map(|k| m.remove(k)).collect()
    }

    /// Beenden, blockierend (App-Ende).
    pub fn kill_all(&self) {
        self.take(|_, _| true).into_iter().for_each(Proc::end);
    }

    /// Beenden im Hintergrund: Projekt-Editor zu, Plugin entfernt, WebView neu geladen (aus Aufrufern auf dem Haupt-Thread).
    /// Nimmt auch Vorbehalte heraus: ein spawn mit offener Freigabefrage startet danach nichts mehr.
    fn kill_bg(&self, f: impl Fn(u64, &Proc) -> bool) {
        let procs = self.take(f);
        if !procs.is_empty() {
            std::thread::spawn(move || procs.into_iter().for_each(Proc::end));
        }
    }

    /// WebView neu geladen: alle, und die alte Seite gilt nicht mehr (erst abmelden, dann beenden: siehe spawn).
    pub fn reset(&self) {
        *guard(&self.1) = None;
        self.kill_bg(|_, _| true);
    }

    pub fn kill_project(&self, root: &Path) {
        self.kill_bg(|_, p| p.root == root);
    }

    /// Blockierend, vor dem Loeschen des Projekts: Windows sperrt Arbeitsordner und offene Dateien lebender Prozesse.
    /// Auch die von Projekten darin (Submodul, Worktree).
    pub fn end_project(&self, root: &Path) {
        self.take(|_, p| p.root.starts_with(root)).into_iter().for_each(Proc::end_wait);
    }

    /// Blockierend (Entfernen wartet darauf, sonst halten die Programme Dateien im Plugin-Ordner offen).
    pub fn kill_plugin(&self, id: &str) {
        self.take(|_, p| p.plugin == id).into_iter().for_each(Proc::end);
    }
}

// ---------- Protokoll ----------

/// Groesse, ab der die Datei nach `<id>.log.1` wandert (die vorige Sicherung faellt weg).
const LOG_MAX: u64 = 256 * 1024;
static LOG: Mutex<()> = Mutex::new(());

/// Eine JSON-Zeile anhaengen, vorher bei Bedarf rotieren.
fn append(dir: &Path, plugin: &str, line: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let f = dir.join(format!("{plugin}.log"));
    if std::fs::metadata(&f).is_ok_and(|m| m.len() + line.len() as u64 + 1 > LOG_MAX) {
        // Haelt jemand die Datei offen (ohne FILE_SHARE_DELETE), scheitert das: dann eben weiter anhaengen statt nichts mehr protokollieren.
        let _ = std::fs::rename(&f, dir.join(format!("{plugin}.log.1")));
    }
    let mut o = std::fs::OpenOptions::new().create(true).append(true).open(&f)?;
    writeln!(o, "{line}")
}

/// Protokoll je Plugin in `<app_data>/plugin-logs/<id>.log`: t (ms seit 1970), event, project, detail. Fehler nur auf stderr.
pub(crate) fn log<R: Runtime>(app: &AppHandle<R>, plugin: &str, event: &str, project: &str, detail: &str) {
    let Ok(dir) = app.path().app_data_dir().map(|d| d.join("plugin-logs")) else { return };
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    let line = json!({ "t": t, "event": event, "project": project, "detail": detail }).to_string();
    let _lock = guard(&LOG);
    if let Err(e) = append(&dir, plugin, &line) {
        eprintln!("Plugin-Protokoll {plugin}: {e}");
    }
}

// ---------- Anzeige fremder Texte ----------

/// Zeichen, die im Dialog einen anderen Text vortaeuschen: Steuerzeichen (Zeilenumbruch), Richtungs- und unsichtbare Zeichen.
pub(crate) fn hidden(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{FEFF}' | '\u{E0000}'..='\u{E007F}'
            // Fuell- und Variationszeichen (unsichtbare Bezeichner, GlassWorm); gleiche Liste wie der Unicode-Scan in plugin_git.rs
            | '\u{115F}' | '\u{1160}' | '\u{3164}' | '\u{FFA0}' | '\u{FE00}'..='\u{FE0F}' | '\u{E0100}'..='\u{E01EF}' | '\u{034F}' | '\u{17B4}' | '\u{17B5}' | '\u{FFF9}'..='\u{FFFB}'
        )
}

/// Text aus fremder Hand fuer Dialog und Protokoll: versteckte Zeichen sichtbar maskiert, hoechstens `max` Zeichen.
pub(crate) fn shown(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).map(|c| if hidden(c) { c.escape_default().to_string() } else { c.to_string() }).collect();
    let rest = s.chars().count().saturating_sub(max);
    if rest > 0 {
        out += &tr!(" … (+{rest} Zeichen)", " … (+{rest} characters)");
    }
    out
}

// ---------- Freigaben ----------

/// Plugin-ID -> Projektordner, in denen es Programme starten darf.
type Grants = BTreeMap<String, Vec<String>>;

fn grants_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("plugin-grants.json"))
}

/// Fehlende oder kaputte Datei: keine Freigaben (dann fragt Rust eben neu).
pub(crate) fn load<T: DeserializeOwned + Default>(f: &Path) -> T {
    std::fs::read_to_string(f).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

pub(crate) fn save<T: Serialize>(f: &Path, g: &T) -> Result<(), String> {
    let tmp = f.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(g).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    crate::files::rename_retry(&tmp, f).map_err(|e| e.to_string())
}

/// Projektschluessel: kanonischer Pfad ohne `\\?\`, so steht er auch im Dialog und im Protokoll.
fn key(root: &Path) -> String {
    plain(root.to_path_buf()).to_string_lossy().into_owned()
}

fn listed(g: &Grants, plugin: &str, root: &Path) -> bool {
    g.get(plugin).is_some_and(|l| l.contains(&key(root)))
}

/// Haelt eine Frage zur Zeit offen (auch plugin_mcp.rs); danach wird die Freigabe neu gelesen (zwei gleichzeitige spawn fragen nur einmal).
pub(crate) static ASK: Mutex<()> = Mutex::new(());
/// Lesen-Aendern-Schreiben der Freigabedateien; getrennt von ASK, damit Entfernen nicht auf eine offene Frage wartet.
static FILE: Mutex<()> = Mutex::new(());
/// Zaehler der "Nein"-Antworten: wer hinter einer solchen Frage wartete, fragt nicht gleich noch einmal (auch mit askAgain).
static NOS: AtomicU64 = AtomicU64::new(0);
/// Zaehler von `forget`: ein "Nein" aus einer vorher geoeffneten Frage darf das Entfernen nicht ueberleben.
static FORGOT: AtomicU64 = AtomicU64::new(0);

/// Dauerhafte Ablehnungen, gleiche Form wie die Freigaben.
fn denials_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(grants_file(app)?.with_file_name("plugin-denials.json"))
}

/// Projekt eintragen bzw. austragen; schreibt nur bei Aenderung. Aufrufer haelt FILE.
fn set_listed(f: &Path, plugin: &str, project: &str, on: bool) -> Result<(), String> {
    let mut g: Grants = load(f);
    let l = g.entry(plugin.to_string()).or_default();
    if l.iter().any(|p| p == project) == on {
        return Ok(());
    }
    if on {
        l.push(project.to_string());
    } else {
        l.retain(|p| p != project);
    }
    g.retain(|_, l| !l.is_empty());
    save(f, &g)
}

/// Freigaben und Ablehnungen eines Plugins vergessen (Entfernen, Zuruecksetzen, Neuinstallation oder andere Quelle).
pub(crate) fn forget(app: &AppHandle, plugin: &str) {
    crate::plugin_mcp::forget(app, plugin);
    let _lock = guard(&FILE);
    FORGOT.fetch_add(1, Ordering::SeqCst);
    for f in [grants_file(app), denials_file(app)].into_iter().flatten() {
        let mut g: Grants = load(&f);
        if g.remove(plugin).is_some() {
            let _ = save(&f, &g);
        }
    }
}

/// Projekte, in denen das Plugin Programme starten darf, und die abgelehnten.
pub(crate) fn projects(app: &AppHandle, plugin: &str) -> (Vec<String>, Vec<String>) {
    let of = |f: Result<PathBuf, String>| f.ok().and_then(|f| load::<Grants>(&f).remove(plugin)).unwrap_or_default();
    (of(grants_file(app)), of(denials_file(app)))
}

/// Stand der Freigabe fuer `ctx.process.access`; eine Freigabe geht vor.
fn state(grants: &Grants, denials: &Grants, plugin: &str, root: &Path) -> &'static str {
    if listed(grants, plugin, root) {
        "granted"
    } else if listed(denials, plugin, root) {
        "denied"
    } else {
        "unasked"
    }
}

/// Nativer Ja/Nein-Dialog, modal zum Hauptfenster. Blockiert: nie auf dem Haupt-Thread aufrufen.
/// Enter, Leertaste (Fokus startet auf dem Standardknopf), Esc und Schliessen ergeben Nein.
pub(crate) fn confirm(app: &AppHandle, title: String, text: String, yes: String, no: String) -> bool {
    confirm_ex(app, title, text, None, None, yes, no)
}

/// Wie `confirm`, mit aufklappbarem Bereich (Windows: "Details" im TaskDialog) fuer lange Listen. `full`: Textdatei, die ein dritter
/// Knopf im Texteditor oeffnet, die Frage bleibt dabei offen. Fuer Text beliebiger Laenge: ein aufgeklappter Bereich, der nicht auf
/// den Bildschirm passt, laesst den TaskDialog auf Hoehe 0 schrumpfen.
/// Zustimmen geht erst nach LOCK_MS: der Dialog holt sich den Fokus, wer gerade tippt oder klickt, soll nichts freigeben.
#[cfg(windows)]
pub(crate) fn confirm_ex<R: Runtime>(app: &AppHandle<R>, title: String, text: String, expanded: Option<String>, full: Option<&Path>, yes: String, no: String) -> bool {
    use windows::core::{HRESULT, PCWSTR};
    use windows::Win32::Foundation::{HWND, LPARAM, S_FALSE, S_OK, WPARAM};
    use windows::Win32::UI::Controls::{
        TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOG_BUTTON, TASKDIALOG_FLAGS, TASKDIALOG_NOTIFICATIONS, TDF_ALLOW_DIALOG_CANCELLATION, TDF_CALLBACK_TIMER, TDF_EXPAND_FOOTER_AREA,
        TDF_POSITION_RELATIVE_TO_WINDOW, TDF_SIZE_TO_CONTENT, TDM_ENABLE_BUTTON, TDN_BUTTON_CLICKED, TDN_CREATED, TDN_TIMER, TD_WARNING_ICON,
    };
    use windows::Win32::UI::WindowsAndMessaging::SendMessageW;
    // Eigener TaskDialog statt rfd: rfd setzt immer den ersten Knopf als Standard, vertauschte Knoepfe machten Esc zum Ja.
    const YES: i32 = 1000;
    const NO: i32 = 1001;
    const FULL: i32 = 1002;
    const LOCK_MS: usize = 1000;
    /// `param`: bei TDN_TIMER die Millisekunden seit dem Oeffnen, bei TDN_BUTTON_CLICKED der Knopf. `data` ist der Zeiger auf `full`.
    unsafe extern "system" fn notify(dlg: HWND, msg: TASKDIALOG_NOTIFICATIONS, param: WPARAM, _: LPARAM, data: isize) -> HRESULT {
        // SAFETY: `dlg` ist der offene Dialog, der diese Funktion gerade aufruft.
        let enable = |on: isize| unsafe { SendMessageW(dlg, TDM_ENABLE_BUTTON.0 as u32, Some(WPARAM(YES as usize)), Some(LPARAM(on))) };
        match msg {
            TDN_CREATED => _ = enable(0),
            TDN_TIMER if param.0 >= LOCK_MS => _ = enable(1),
            TDN_BUTTON_CLICKED if param.0 == FULL as usize => {
                // SAFETY: zeigt auf `full` in confirm_ex, das bis nach TaskDialogIndirect lebt.
                if let Some(f) = unsafe { &*(data as *const Option<&Path>) } {
                    let _ = crate::open_system(f);
                }
                // Der Dialog bleibt offen.
                return S_FALSE;
            }
            _ => {}
        }
        S_OK
    }
    let w = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (title, text, yes, no) = (w(&title), w(&text), w(&yes), w(&no));
    let (more, less) = (w(&tr!("Details", "Details")), w(&tr!("Weniger", "Less")));
    let expanded = expanded.map(|e| w(&e));
    let show = w(&show_all());
    let mut buttons = vec![TASKDIALOG_BUTTON { nButtonID: YES, pszButtonText: PCWSTR(yes.as_ptr()) }, TASKDIALOG_BUTTON { nButtonID: NO, pszButtonText: PCWSTR(no.as_ptr()) }];
    if full.is_some() {
        buttons.insert(0, TASKDIALOG_BUTTON { nButtonID: FULL, pszButtonText: PCWSTR(show.as_ptr()) });
    }
    let parent = app.get_webview_window("main").and_then(|w| w.hwnd().ok()).unwrap_or(HWND::default());
    let cfg = TASKDIALOGCONFIG {
        cbSize: std::mem::size_of::<TASKDIALOGCONFIG>() as u32,
        hwndParent: parent,
        // Aufgeklappter Bereich im Fussbereich (kleinere Schrift): der Dialog wird weniger hoch.
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION | TDF_SIZE_TO_CONTENT | TDF_POSITION_RELATIVE_TO_WINDOW | TDF_CALLBACK_TIMER | if expanded.is_some() { TDF_EXPAND_FOOTER_AREA } else { TASKDIALOG_FLAGS(0) },
        pszWindowTitle: PCWSTR(title.as_ptr()),
        pszContent: PCWSTR(text.as_ptr()),
        Anonymous1: TASKDIALOGCONFIG_0 { pszMainIcon: TD_WARNING_ICON },
        pszExpandedInformation: expanded.as_ref().map_or(PCWSTR::null(), |e| PCWSTR(e.as_ptr())),
        pszCollapsedControlText: if expanded.is_some() { PCWSTR(more.as_ptr()) } else { PCWSTR::null() },
        pszExpandedControlText: if expanded.is_some() { PCWSTR(less.as_ptr()) } else { PCWSTR::null() },
        pButtons: buttons.as_ptr(),
        cButtons: buttons.len() as u32,
        nDefaultButton: NO,
        pfCallback: Some(notify),
        lpCallbackData: &raw const full as isize,
        ..Default::default()
    };
    let mut pressed = 0;
    // SAFETY: alle Zeiger zeigen auf Puffer, die bis nach dem Aufruf leben.
    unsafe { TaskDialogIndirect(&cfg, Some(&mut pressed), None, None) }.is_ok() && pressed == YES
}

/// Nativer Ja/Nein-Dialog ueber das Dialog-Plugin (rfd). Esc und Schliessen ergeben Nein.
// shortcut: macOS/Linux ungeprueft; der Standardknopf (Enter) ist dort der erste, also "yes". Vertauschen geht nicht
// (das Dialog-Plugin macht aus Esc den Text des zweiten Knopfs). Mit den ersten macOS/Linux-Builds nativ wie unter Windows loesen.
#[cfg(not(windows))]
pub(crate) fn confirm_ex<R: Runtime>(app: &AppHandle<R>, title: String, text: String, expanded: Option<String>, full: Option<&Path>, yes: String, no: String) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};
    // Ohne aufklappbaren Bereich: die Liste steht unter dem Text.
    let text = match expanded {
        Some(e) => format!("{text}\n\n{e}"),
        None => text,
    };
    loop {
        let buttons = if full.is_some() { MessageDialogButtons::YesNoCancelCustom(yes.clone(), show_all(), no.clone()) } else { MessageDialogButtons::OkCancelCustom(yes.clone(), no.clone()) };
        let mut d = app.dialog().message(&text).title(&title).kind(MessageDialogKind::Warning).buttons(buttons);
        if let Some(w) = app.get_webview_window("main") {
            d = d.parent(&w);
        }
        match (d.blocking_show_with_result(), full) {
            // Oeffnen und dieselbe Frage noch einmal stellen.
            (MessageDialogResult::Custom(s), Some(f)) if s == show_all() => {
                let _ = crate::open_system(f);
            }
            (r, _) => return matches!(r, MessageDialogResult::Custom(s) if s == yes),
        }
    }
}

fn show_all() -> String {
    tr!("Alles anzeigen", "Show all")
}

fn cancelled() -> String {
    tr!("Abgebrochen: Editor geschlossen, Erweiterung entfernt oder App neu geladen", "Cancelled: editor closed, extension removed or app reloaded")
}

/// Freigabe pruefen, sonst nativ fragen; Antwort und Ablehnung landen im Protokoll. `id`: Vorbehalt in Procs; fehlt er nach
/// der Frage, wurde waehrenddessen abgebrochen und es gibt keine Freigabe. `again`: trotz frueherer Ablehnung fragen.
fn ensure_grant(app: &AppHandle, m: &Value, plugin: &str, root: &Path, line: &str, id: u64, again: bool) -> Result<(), String> {
    let (name, version) = (m["name"].as_str().unwrap_or(plugin), m["version"].as_str().unwrap_or("?"));
    let project = key(root);
    let no = || {
        tr!(
            "„{name}“ darf in {project} keine Programme starten (abgelehnt). Zurücknehmen: Einstellungen › Erweiterungen › Details.",
            "“{name}” may not start programs in {project} (denied). To undo: Settings › Extensions › Details."
        )
    };
    let (file, refused) = (grants_file(app)?, denials_file(app)?);
    // Erst ohne ASK: ein offener Dialog soll schon freigegebene Plugins nicht aufhalten. Unter ASK noch einmal (eben erteilt?).
    if listed(&load(&file), plugin, root) {
        return Ok(());
    }
    let nos = NOS.load(Ordering::SeqCst);
    let _ask = guard(&ASK);
    if listed(&load(&file), plugin, root) {
        return Ok(());
    }
    if listed(&load(&refused), plugin, root) && (!again || NOS.load(Ordering::SeqCst) != nos) {
        return Err(no());
    }
    // Hat in der Warteschlange vor ASK schon jemand abgebrochen (z. B. Reload), nicht mehr fragen.
    if !guard(&app.state::<Procs>().0).contains_key(&id) {
        return Err(cancelled());
    }
    let shown_project = shown(&project, 500);
    // Nur die mitgelieferte: sonst behauptete eine installierte mit der id "lsp", mitgeliefert zu sein.
    let (title, text) = if plugin == "lsp" && crate::plugins::bundled(plugin).is_some() {
        (
            tr!("Language-Server erlauben?", "Allow language servers?"),
            tr!(
                "Die mitgelieferte Erweiterung „Language-Server“ möchte in diesem Projekt Programme starten:\n\n{shown_project}\n\nProgramm: {line}\n\n\
                 Language-Server prüfen den Code und liefern Fehler, Vervollständigung und Sprünge. Sie führen dabei Code aus dem Projekt aus \
                 (z. B. Build-Skripte und Plugins). Erlaube das nur, wenn du dem Projekt vertraust. Fehlt ein Server, lädt die Erweiterung ihn herunter.\n\n\
                 Die Freigabe gilt für alle Programme dieser Erweiterung in diesem Projekt.",
                "The built-in extension “Language Server” wants to start programs in this project:\n\n{shown_project}\n\nProgram: {line}\n\n\
                 Language servers check the code and provide errors, completion and navigation. In doing so they run code from the project \
                 (e.g. build scripts and plugins). Only allow this if you trust the project. If a server is missing, the extension downloads it.\n\n\
                 The permission covers all programs of this extension in this project."
            ),
        )
    } else {
        (
            tr!("Erweiterung darf Programme starten?", "Allow extension to start programs?"),
            tr!(
                "Die Erweiterung „{name}“ ({plugin}, Version {version}) möchte in diesem Projekt Programme starten:\n\n{shown_project}\n\nProgramm: {line}\n\n\
                 Programme laufen mit deinen Rechten und können Projektcode ausführen (z. B. Language-Server, Build-Skripte). \
                 Die Freigabe gilt für alle Programme dieser Erweiterung in diesem Projekt.",
                "The extension “{name}” ({plugin}, version {version}) wants to start programs in this project:\n\n{shown_project}\n\nProgram: {line}\n\n\
                 Programs run with your rights and can execute project code (e.g. language servers, build scripts). \
                 The permission covers all programs of this extension in this project."
            ),
        )
    };
    let forgot = FORGOT.load(Ordering::SeqCst);
    let ok = confirm(app, title, text, tr!("Erlauben", "Allow"), tr!("Nicht erlauben", "Don't allow"));
    if !ok {
        log(app, plugin, "deny", &project, line);
        NOS.fetch_add(1, Ordering::SeqCst);
        // Gilt auch, wenn waehrenddessen neu geladen wurde; nicht, wenn inzwischen entfernt oder zurueckgesetzt wurde.
        let _file = guard(&FILE);
        if FORGOT.load(Ordering::SeqCst) == forgot {
            set_listed(&refused, plugin, &project, true)?;
        }
        return Err(no());
    }
    // Unter FILE pruefen und eintragen: Entfernen (kill_plugin, dann forget unter FILE) kommt nicht dazwischen.
    let _file = guard(&FILE);
    if !guard(&app.state::<Procs>().0).contains_key(&id) {
        log(app, plugin, "grant-cancelled", &project, line);
        return Err(cancelled());
    }
    log(app, plugin, "grant", &project, line);
    set_listed(&refused, plugin, &project, false)?;
    set_listed(&file, plugin, &project, true)
}

// ---------- Pfade ----------

/// Projekt mit offenem Editor (wie das preview-Schema), kanonisch.
fn open_project(app: &AppHandle, repo: &str) -> Result<PathBuf, String> {
    let root = Path::new(repo).canonicalize().map_err(|e| tr!("Projekt nicht gefunden: {e}", "Project not found: {e}"))?;
    if !app.state::<crate::preview::PreviewRoots>().has(&root) {
        return Err(tr!("Kein Editor offen für {repo}", "No editor open for {repo}"));
    }
    Ok(root)
}

/// Arbeitsordner: relativ zum Projekt (Waechter wie bei den fs-Commands) oder absolut im Datenordner des Plugins.
fn cwd_in(repo: &str, data: &Path, cwd: &str) -> Result<PathBuf, String> {
    let outside = || tr!("Arbeitsordner muss im Projekt oder im Datenordner der Erweiterung liegen: {cwd}", "Working folder must be inside the project or the extension's data folder: {cwd}");
    let dir = if Path::new(cwd).is_absolute() {
        let real = Path::new(cwd).canonicalize().map_err(|_| outside())?;
        let data = data.canonicalize().map_err(|e| e.to_string())?;
        if !real.starts_with(&data) {
            return Err(outside());
        }
        real
    } else if cwd.is_empty() {
        // "" ist der Projektordner (within lehnt den leeren Pfad ab).
        Path::new(repo).canonicalize().map_err(|e| e.to_string())?
    } else {
        crate::files::within(repo, cwd)?
    };
    if dir.is_dir() { Ok(dir) } else { Err(tr!("Arbeitsordner nicht gefunden: {cwd}", "Working folder not found: {cwd}")) }
}

/// Ein Ordner aus `which`: absolut, "~/..." oder "${env:NAME}/...". None: Variable fehlt (oder ist relativ), der Eintrag entfaellt.
/// Andere Ersetzungen und ".." sind Fehler. Die Meldung nennt nur die Eingabe, nie einen Wert aus der Umgebung.
fn expand(dir: &str, home: &Path, env: impl Fn(&str) -> Option<OsString>) -> Result<Option<PathBuf>, String> {
    const SEP: [char; 2] = ['/', '\\'];
    let bad = || tr!("Ungültiger Ordner für which: {dir}", "Invalid folder for which: {dir}");
    if dir.split(SEP).any(|p| p == "..") {
        return Err(bad());
    }
    let (base, rest) = if let Some(rest) = dir.strip_prefix('~') {
        (Some(home.to_path_buf()), rest)
    } else if let Some(var) = dir.strip_prefix("${env:") {
        let (name, rest) = var.split_once('}').ok_or_else(bad)?;
        if name.is_empty() || name.contains(['$', '{', '=', '/', '\\']) {
            return Err(bad());
        }
        (env(name).map(PathBuf::from), rest)
    } else if dir.starts_with(['$', '%']) || dir.contains("${") {
        return Err(bad());
    } else {
        return Ok(Some(PathBuf::from(dir)));
    };
    if !(rest.is_empty() || rest.starts_with(SEP)) || rest.contains("${") {
        return Err(bad());
    }
    Ok(base.filter(|b| b.is_absolute()).map(|b| b.join(rest.trim_start_matches(SEP))))
}

/// Programm suchen: node_modules/.bin des Projekts (nur mit Freigabe), dann `dirs` (absolut), dann PATH.
fn find(root: &Path, name: &str, dirs: &[PathBuf], local: bool) -> Option<PathBuf> {
    if name.is_empty() || name.contains(['/', '\\']) || Path::new(name).is_absolute() {
        return None;
    }
    local
        .then(|| crate::lsp::local_bin(root, root, name, cfg!(windows), Path::is_file))
        .flatten()
        .or_else(|| dirs.iter().filter(|d| d.is_absolute()).find_map(|d| crate::deps::exe_in(d, name)))
        .or_else(|| crate::deps::which(name))
        .map(plain)
}

/// Befehlszeile fuer Dialog und Protokoll; Argumente mit Leerzeichen in Anfuehrungszeichen, versteckte Zeichen maskiert.
fn cmdline(command: &str, args: &[String]) -> String {
    let line = std::iter::once(command).chain(args.iter().map(String::as_str)).map(|a| if a.is_empty() || a.contains(' ') { format!("\"{a}\"") } else { a.to_string() }).collect::<Vec<_>>().join(" ");
    shown(&line, 2000)
}

/// Laengster gueltiger UTF-8-Anfang als Text; ein am Ende abgeschnittenes Zeichen bleibt fuer den naechsten Read liegen.
fn utf8_take(buf: &mut Vec<u8>) -> String {
    let cut = match std::str::from_utf8(buf) {
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        _ => buf.len(),
    };
    let rest = buf.split_off(cut);
    let s = String::from_utf8_lossy(buf).into_owned();
    *buf = rest;
    s
}

/// Laengste stderr-Zeile; laengere gehen in Stuecken raus, damit der Puffer begrenzt bleibt.
const MAX_LINE: usize = 64 * 1024;

/// Ganze Zeilen aus buf entnehmen (ohne \n und \r am Ende); ist der Rest laenger als MAX_LINE, auch ihn.
pub(crate) fn lines_take(buf: &mut Vec<u8>) -> Vec<String> {
    let mut out = Vec::new();
    let mut start = 0;
    while let Some(i) = buf[start..].iter().position(|b| *b == b'\n') {
        out.push(String::from_utf8_lossy(&buf[start..start + i]).trim_end_matches('\r').to_string());
        start += i + 1;
    }
    buf.drain(..start);
    if buf.len() >= MAX_LINE {
        out.push(String::from_utf8_lossy(buf).into_owned());
        buf.clear();
    }
    out
}

// ---------- Commands ----------

/// Programm fuer ein Plugin starten (ctx.process.spawn). Liefert die Prozess-ID fuer send/end/kill.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn plugin_spawn(app: AppHandle, page: String, plugin: String, repo: String, command: String, args: Vec<String>, cwd: String, env: HashMap<String, String>, rpc: bool, ask_again: bool, on: Channel<Msg>) -> Result<u64, String> {
    crate::git::blocking(move || spawn(&app, &page, &plugin, &repo, &command, &args, &cwd, &env, rpc, ask_again, on)).await
}

/// Fehler fuer spawn mit fremder Seitenmarke; die aktuelle Seite meldet sich darauf neu an und versucht es einmal (ctxapi.ts).
const STALE_PAGE: &str = "stale-page";

/// Die geladene Seite meldet sich an; nur spawns mit ihrer Marke gelten. Grund: Bricht ein Reload einen haengenden invoke
/// ab (z. B. waehrend der Freigabefrage), schickt Tauri ihn aus der alten Seite per postMessage noch einmal; ohne Marke
/// stellte die neue Seite eine zweite Frage und der Prozess gehoerte danach niemandem.
#[tauri::command]
pub fn plugin_proc_page(state: State<Procs>, page: String) {
    *guard(&state.1) = Some(page);
}

#[allow(clippy::too_many_arguments)]
fn spawn(app: &AppHandle, page: &str, plugin: &str, repo: &str, command: &str, args: &[String], cwd: &str, env: &HashMap<String, String>, rpc: bool, ask_again: bool, on: Channel<Msg>) -> Result<u64, String> {
    if !valid_id(plugin) {
        return Err(tr!("Ungültige Plugin-ID", "Invalid plugin ID"));
    }
    // Das Manifest auf der Platte zaehlt, nicht was JS behauptet; Name und Version stehen gleich im Dialog.
    let m = crate::plugins::installed_manifest(app, plugin)?;
    crate::plugins::check_manifest(&m)?;
    let name = m["name"].as_str().unwrap_or(plugin).to_string();
    if m["permissions"]["process"] != true {
        return Err(tr!("Erweiterung „{name}“ darf keine Programme starten (permissions.process fehlt im Manifest)", "Extension “{name}” may not start programs (permissions.process missing in the manifest)"));
    }
    let root = open_project(app, repo)?;
    let data = crate::plugins::data_dir(app, plugin)?;
    std::fs::create_dir_all(&data).map_err(|e| e.to_string())?;
    let dir = cwd_in(repo, &data, cwd)?;
    // Vor der Frage aufloesen: Dialog und Protokoll zeigen, was wirklich startet (node_modules/.bin geht PATH vor).
    let prog = if Path::new(command).is_absolute() { Some(PathBuf::from(command)).filter(|p| p.is_file()).map(plain) } else { find(&root, command, &[], true) }
        .ok_or_else(|| tr!("Programm nicht gefunden: {command}", "Program not found: {command}"))?;
    let line = cmdline(&prog.to_string_lossy(), args);

    // Vorbehalt: Editor zu, Plugin entfernt oder Reload waehrend der Frage nehmen ihn heraus, dann startet nichts.
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let procs = app.state::<Procs>();
    let (tx, rx) = mpsc::sync_channel::<Option<String>>(STDIN_QUEUE);
    let killed = Arc::new(AtomicBool::new(false));
    let queued = Arc::new(AtomicUsize::new(0));
    guard(&procs.0).insert(id, Proc { plugin: plugin.into(), root: root.clone(), pid: 0, tx, queued: queued.clone(), killed: killed.clone(), job: None });
    // Erst eintragen, dann die Seite pruefen: ein reset dazwischen nimmt den Vorbehalt heraus oder hat schon abgemeldet.
    if guard(&procs.1).as_deref() != Some(page) {
        guard(&procs.0).remove(&id);
        return Err(STALE_PAGE.into());
    }
    let ready = ensure_grant(app, &m, plugin, &root, &line, id, ask_again).and_then(|()| open_project(app, repo)).and_then(|_| {
        if guard(&procs.0).contains_key(&id) { Ok(()) } else { Err(cancelled()) }
    });
    if let Err(e) = ready {
        guard(&procs.0).remove(&id);
        return Err(e);
    }

    let mut c = crate::quiet(&prog.to_string_lossy());
    c.args(args).envs(env).current_dir(plain(dir.clone())).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // dotnet-Tools (csharp-ls) suchen die Runtime nur am Standardort; bei ~/.dotnet, %LOCALAPPDATA% oder Homebrew braucht es DOTNET_ROOT.
    if prog.parent().is_some_and(|d| d.ends_with(".dotnet/tools")) && std::env::var_os("DOTNET_ROOT").is_none() && !env.keys().any(|k| k.eq_ignore_ascii_case("DOTNET_ROOT")) {
        if let Some(d) = crate::deps::which("dotnet").and_then(|p| p.canonicalize().ok()).and_then(|p| p.parent().map(|d| plain(d.to_path_buf()))) {
            c.env("DOTNET_ROOT", d);
        }
    }
    // Eigene Gruppe: kill_tree trifft auch Kinder.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut c, 0);
    let mut child = match c.spawn() {
        Ok(c) => c,
        Err(e) => {
            guard(&procs.0).remove(&id);
            return Err(tr!("{command} konnte nicht gestartet werden: {e}", "{command} could not be started: {e}"));
        }
    };
    let pid = child.id();
    let job = Job::new(&child);
    {
        let mut map = guard(&procs.0);
        let Some(p) = map.get_mut(&id) else {
            // Zwischen Frage und Start abgebrochen: das Kind gehoert niemandem.
            drop(map);
            Proc { plugin: plugin.into(), root, pid, tx: mpsc::sync_channel(0).0, queued, killed, job }.end();
            let _ = child.wait();
            return Err(cancelled());
        };
        p.pid = pid;
        p.job = job;
    }
    log(app, plugin, "spawn", &key(&root), &format!("{line} (cwd {})", plain(dir).display()));
    let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());

    std::thread::spawn(move || {
        let Some(mut w) = stdin else { return };
        // None (end) oder Kanal zu: stdin faellt hier weg und schliesst sich.
        while let Ok(Some(m)) = rx.recv() {
            let r = if rpc { write!(w, "Content-Length: {}\r\n\r\n", m.len()).and_then(|()| w.write_all(m.as_bytes())) } else { w.write_all(m.as_bytes()) };
            if r.and_then(|()| w.flush()).is_err() {
                return;
            }
            queued.fetch_sub(m.len(), Ordering::Relaxed);
        }
    });
    let on = Arc::new(on);
    let reader = {
        let (on, app) = (on.clone(), app.clone());
        std::thread::spawn(move || {
            let Some(mut r) = stdout else { return };
            let (mut buf, mut chunk, mut last) = (Vec::new(), vec![0u8; 64 << 10], std::time::Instant::now());
            while let Ok(n @ 1..) = r.read(&mut chunk) {
                buf.extend_from_slice(&chunk[..n]);
                let msg = if rpc {
                    let mut d = Vec::new();
                    while let Some(m) = crate::lsp::frame(&mut buf) {
                        match m {
                            Ok(m) => d.push(m),
                            Err(e) => {
                                // Datenstrom nicht mehr synchron (oder bewusst kaputt): Bisheriges liefern, melden, Prozess beenden.
                                if !d.is_empty() {
                                    let _ = on.send(Msg::Rpc { d });
                                }
                                let _ = on.send(Msg::Err { d: format!("{e}\n") });
                                app.state::<Procs>().kill_bg(|k, _| k == id);
                                return;
                            }
                        }
                    }
                    (!d.is_empty()).then_some(Msg::Rpc { d })
                } else {
                    Some(utf8_take(&mut buf)).filter(|d| !d.is_empty()).map(|d| Msg::Out { d })
                };
                if let Some(m) = msg {
                    pace(&mut last);
                    if on.send(m).is_err() {
                        return;
                    }
                }
            }
        })
    };
    let errs = {
        let on = on.clone();
        std::thread::spawn(move || {
            let Some(mut e) = stderr else { return };
            // Als Bytes: Ausgabe in der Windows-Codepage beendet das Lesen sonst.
            let (mut buf, mut chunk, mut last) = (Vec::new(), vec![0u8; 64 << 10], std::time::Instant::now());
            while let Ok(n @ 1..) = e.read(&mut chunk) {
                buf.extend_from_slice(&chunk[..n]);
                let lines = lines_take(&mut buf);
                if lines.is_empty() {
                    continue;
                }
                pace(&mut last);
                if on.send(Msg::Err { d: lines.into_iter().map(|l| l + "\n").collect() }).is_err() {
                    return;
                }
            }
            if !buf.is_empty() {
                let _ = on.send(Msg::Err { d: String::from_utf8_lossy(&buf).into_owned() + "\n" });
            }
        })
    };
    let app = app.clone();
    std::thread::spawn(move || {
        let code = child.wait().ok().and_then(|s| s.code());
        // Letzte Ausgabe abwarten; haelt ein Enkel die Pipes offen, nicht ewig.
        for _ in 0..20 {
            if reader.is_finished() && errs.is_finished() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let code = if killed.load(Ordering::Relaxed) { None } else { code };
        // Mit dem Prozess endet sein Baum: uebrige Kinder (Job bzw. Prozessgruppe) beenden.
        let state = app.state::<Procs>();
        let rest = state.take(|k, p| k == id && p.pid == pid);
        rest.into_iter().for_each(Proc::end);
        let _ = on.send(Msg::Exit { code });
    });
    Ok(id)
}

/// Hoechstens so viele Nachrichten bzw. Bytes warten auf stdin (eine einzelne groessere geht in die leere Warteschlange);
/// danach meldet send STDIN_FULL, und ctxapi.ts schickt dieselbe Nachricht spaeter noch einmal.
const STDIN_QUEUE: usize = 1024;
const STDIN_BYTES: usize = 64 << 20;
const STDIN_FULL: &str = "full";

/// Nachricht in die stdin-Warteschlange, ohne zu blockieren (die Commands laufen auf dem Haupt-Thread).
fn queue(state: &Procs, id: u64, m: Option<String>) -> Result<(), String> {
    let map = guard(&state.0);
    let p = map.get(&id).filter(|p| p.pid != 0).ok_or_else(|| tr!("Prozess läuft nicht", "Process is not running"))?;
    let (len, waiting) = (m.as_ref().map_or(0, String::len), p.queued.load(Ordering::Relaxed));
    if waiting > 0 && waiting + len > STDIN_BYTES {
        return Err(STDIN_FULL.into());
    }
    // Vor dem Senden zaehlen, sonst zieht der Schreib-Thread ab, was noch nicht da ist.
    p.queued.fetch_add(len, Ordering::Relaxed);
    p.tx.try_send(m).map_err(|e| {
        p.queued.fetch_sub(len, Ordering::Relaxed);
        match e {
            mpsc::TrySendError::Full(_) => STDIN_FULL.into(),
            mpsc::TrySendError::Disconnected(_) => tr!("Prozess läuft nicht", "Process is not running"),
        }
    })
}

/// Text (text) bzw. eine JSON-Nachricht (jsonrpc, Rust rahmt) an stdin.
#[tauri::command]
pub fn plugin_proc_send(state: State<Procs>, id: u64, data: String) -> Result<(), String> {
    queue(&state, id, Some(data))
}

/// stdin schliessen.
#[tauri::command]
pub fn plugin_proc_end(state: State<Procs>, id: u64) -> Result<(), String> {
    queue(&state, id, None)
}

/// Prozessbaum beenden; unbekannt (schon beendet): nichts.
#[tauri::command]
pub async fn plugin_proc_kill(app: AppHandle, id: u64) -> Result<(), String> {
    crate::git::blocking(move || {
        app.state::<Procs>().take(|k, _| k == id).into_iter().for_each(Proc::end);
        Ok(())
    })
    .await
}

/// ctx.process.access: Stand der Projektfreigabe, fragt nie.
#[tauri::command]
pub async fn plugin_access(app: AppHandle, plugin: String, repo: String) -> Result<&'static str, String> {
    crate::git::blocking(move || {
        if !valid_id(&plugin) {
            return Err(tr!("Ungültige Plugin-ID", "Invalid plugin ID"));
        }
        let root = open_project(&app, &repo)?;
        Ok(state(&load(&grants_file(&app)?), &load(&denials_file(&app)?), &plugin, &root))
    })
    .await
}

/// ctx.process.which: node_modules/.bin nur mit erteilter Freigabe (ohne Dialog) und `local`, dann dirs, dann PATH.
#[tauri::command]
pub async fn plugin_which(app: AppHandle, plugin: String, repo: String, name: String, dirs: Vec<String>, local: bool) -> Result<Option<String>, String> {
    crate::git::blocking(move || {
        if !valid_id(&plugin) {
            return Err(tr!("Ungültige Plugin-ID", "Invalid plugin ID"));
        }
        let root = open_project(&app, &repo)?;
        let local = local && listed(&load(&grants_file(&app)?), &plugin, &root);
        let home = crate::skills::home();
        let dirs = dirs.iter().filter_map(|d| expand(d, &home, |v| std::env::var_os(v)).transpose()).collect::<Result<Vec<_>, _>>()?;
        Ok(find(&root, &name, &dirs, local).map(|p| p.to_string_lossy().into_owned()))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_bleibt_ganz() {
        let s = "aä€😀".as_bytes().to_vec();
        // Jede Schnittstelle: zusammengesetzt kommt derselbe Text heraus, nie ein Ersatzzeichen.
        for cut in 0..=s.len() {
            let mut buf = s[..cut].to_vec();
            let mut out = utf8_take(&mut buf);
            buf.extend_from_slice(&s[cut..]);
            out += &utf8_take(&mut buf);
            assert_eq!(out, "aä€😀", "Schnitt {cut}");
            assert!(buf.is_empty());
        }
        // Kaputte Bytes mitten drin: ersetzt, nicht haengen geblieben.
        let mut buf = vec![b'a', 0xff, b'b'];
        assert_eq!(utf8_take(&mut buf), "a\u{fffd}b");
        assert!(buf.is_empty());
    }

    #[test]
    fn stderr_zeilen_begrenzt() {
        let mut buf = b"a\r\nb\nhalb".to_vec();
        assert_eq!(lines_take(&mut buf), ["a", "b"]);
        assert_eq!(buf, b"halb");
        // Ohne Zeilenende waechst der Puffer nicht ueber MAX_LINE.
        let mut buf = vec![b'x'; MAX_LINE];
        assert_eq!(lines_take(&mut buf).len(), 1);
        assert!(buf.is_empty());
    }

    #[test]
    fn versteckte_zeichen_sichtbar() {
        assert_eq!(shown("a\nb\u{202E}c", 100), "a\\nb\\u{202e}c");
        for c in ['\u{2028}', '\u{2029}', '\u{061C}', '\u{00AD}', '\u{180E}', '\u{E0041}', '\u{E007F}'] {
            assert!(hidden(c), "{c:?}");
        }
        assert!(!hidden('ä') && !hidden('\u{202F}'));
        assert!(shown(&"x".repeat(30), 10).starts_with("xxxxxxxxxx …"));
        assert_eq!(cmdline("C:\\p\\node.exe", &["-e".into(), "a b".into(), "".into(), "\n\nOK".into()]), "C:\\p\\node.exe -e \"a b\" \"\" \\n\\nOK");
    }

    #[test]
    fn arbeitsordner_nur_projekt_oder_datenordner() {
        let t = crate::test_util::Tmp::new("pproc-cwd");
        for d in ["repo/sub", "repo/.git", "data/x", "anders"] {
            std::fs::create_dir_all(t.join(d)).unwrap();
        }
        let repo = t.join("repo").to_string_lossy().into_owned();
        let data = t.join("data");
        let canon = |p: &str| t.join(p).canonicalize().unwrap();
        assert_eq!(cwd_in(&repo, &data, "").unwrap().canonicalize().unwrap(), canon("repo"));
        assert_eq!(cwd_in(&repo, &data, "sub").unwrap().canonicalize().unwrap(), canon("repo/sub"));
        assert_eq!(cwd_in(&repo, &data, &t.join("data/x").to_string_lossy()).unwrap(), canon("data/x"));
        assert_eq!(cwd_in(&repo, &data, &t.join("data").to_string_lossy()).unwrap(), canon("data"));
        for bad in ["..", "../anders", "sub/../../anders", ".git", "fehlt"] {
            assert!(cwd_in(&repo, &data, bad).is_err(), "{bad}");
        }
        for bad in ["anders", "repo", "data/../anders"] {
            assert!(cwd_in(&repo, &data, &t.join(bad).to_string_lossy()).is_err(), "{bad}");
        }
    }

    #[test]
    fn freigabe_je_plugin_und_projekt() {
        let t = crate::test_util::Tmp::new("pproc-grants");
        let f = t.join("plugin-grants.json");
        let (a, b) = (t.join("a"), t.join("b"));
        assert!(!listed(&load(&f), "p", &a));
        std::fs::write(&f, "kaputt").unwrap();
        assert!(load::<Grants>(&f).is_empty());
        std::fs::remove_file(&f).unwrap();
        set_listed(&f, "p", &key(&a), true).unwrap();
        set_listed(&f, "p", &key(&a), true).unwrap();
        let g: Grants = load(&f);
        assert_eq!(g["p"].len(), 1);
        assert!(listed(&g, "p", &a));
        assert!(!listed(&g, "p", &b), "anderes Projekt");
        assert!(!listed(&g, "q", &a), "anderes Plugin");
        let none = Grants::new();
        assert_eq!(state(&g, &g, "p", &a), "granted");
        assert_eq!(state(&none, &g, "p", &a), "denied");
        assert_eq!(state(&g, &g, "p", &b), "unasked");
        set_listed(&f, "p", &key(&a), false).unwrap();
        assert!(load::<Grants>(&f).is_empty());
    }

    #[test]
    fn protokoll_rotiert() {
        let t = crate::test_util::Tmp::new("pproc-log");
        let line = "x".repeat(1000);
        for _ in 0..300 {
            append(&t, "p", &line).unwrap();
        }
        let cur = std::fs::metadata(t.join("p.log")).unwrap().len();
        let old = std::fs::metadata(t.join("p.log.1")).unwrap().len();
        assert!(cur <= LOG_MAX && old <= LOG_MAX && old > LOG_MAX - 2000, "{cur} {old}");
        assert_eq!(cur + old, 300 * 1001);
    }

    #[test]
    fn which_ordner() {
        let home = std::env::temp_dir();
        let env = |v: &str| match v {
            "ABS" => Some(home.join("v").into_os_string()),
            "REL" => Some("rel".into()),
            _ => None,
        };
        let at = |d: &str| expand(d, &home, env);
        assert_eq!(at("~/.cargo/bin"), Ok(Some(home.join(".cargo/bin"))));
        assert_eq!(at("${env:ABS}"), Ok(Some(home.join("v").join(""))));
        assert_eq!(at("${env:ABS}//bin"), Ok(Some(home.join("v").join("bin"))));
        for gone in ["${env:FEHLT}/bin", "${env:REL}/bin"] {
            assert_eq!(at(gone), Ok(None), "{gone}");
        }
        for bad in ["~user/bin", "$HOME/bin", "${HOME}/bin", "%HOME%/bin", "${env:}/x", "${env:ABS", "${env:ABS}x", "~/${env:ABS}", "~/a/../b", "C:\\a\\..\\b", "/x/${env:ABS}"] {
            assert!(at(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn stdin_voll() {
        let procs = Procs::default();
        let (tx, rx) = mpsc::sync_channel(2);
        let queued = Arc::new(AtomicUsize::new(0));
        guard(&procs.0).insert(1, Proc { plugin: "p".into(), root: PathBuf::new(), pid: 1, tx, queued: queued.clone(), killed: Arc::default(), job: None });
        let send = |n: usize| queue(&procs, 1, Some("x".repeat(n)));
        assert!(send(STDIN_BYTES + 1).is_ok(), "groesser als die Grenze, aber allein");
        assert_eq!(send(1), Err(STDIN_FULL.into()));
        rx.recv().unwrap();
        queued.store(0, Ordering::Relaxed);
        assert!(send(1).is_ok() && send(1).is_ok());
        assert_eq!(send(1), Err(STDIN_FULL.into()), "Anzahl");
        assert_eq!(queued.load(Ordering::Relaxed), 2, "Abgelehntes zaehlt nicht");
    }

    #[test]
    fn programm_suche() {
        let t = crate::test_util::Tmp::new("pproc-find");
        let exe = if cfg!(windows) { "tool.cmd" } else { "tool" };
        for d in ["repo/node_modules/.bin", "extra"] {
            std::fs::create_dir_all(t.join(d)).unwrap();
            std::fs::write(t.join(d).join(exe), "").unwrap();
        }
        let root = t.join("repo").canonicalize().unwrap();
        let extra = t.join("extra");
        let found = |name: &str, dirs: &[PathBuf], local| find(&root, name, dirs, local).map(|p| p.parent().unwrap().file_name().unwrap().to_string_lossy().into_owned());
        assert_eq!(found("tool", &[], true).as_deref(), Some(".bin"));
        // Name mit Endung findet dieselbe Datei.
        assert_eq!(found(exe, &[], true).as_deref(), Some(".bin"));
        // Ohne Freigabe kein node_modules/.bin, relative dirs zaehlen nicht.
        assert_eq!(found("tool", std::slice::from_ref(&extra), false).as_deref(), Some("extra"));
        assert_eq!(found("tool", &["extra".into()], false), None);
        for bad in ["", "a/b", "..\\tool"] {
            assert!(find(&root, bad, std::slice::from_ref(&extra), true).is_none(), "{bad}");
        }
    }
}
