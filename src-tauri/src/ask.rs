//! Sicherheitsfragen in einem eigenen Fenster der App, mit eigenem Schema `ask://` (eigener Origin, alles eingebettet).
//! Schutz gegen Versehen und gegen Tricks innerhalb der Seite, keine Grenze gegen eine installierte Erweiterung: die hat volles
//! Vertrauen (Terminal). Antworten nimmt nur das Schema an, nur vom Label des offenen Fragefensters und mit dessen Einmal-Token;
//! das Haupt-Webview hat keine Tauri-Rechte, die ein Fenster per Label ansprechen (unten: eigene Commands fuers aufrufende Fenster).

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, Runtime, UriSchemeResponder, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;

use crate::plugin_proc::guard;
use crate::preview::status;

/// So lange nach dem Zeigen zaehlen weder Tasten noch "Erlauben": die Frage kann beim Tippen oder Klicken aufgehen.
const LOCK: Duration = Duration::from_millis(1000);
/// Meldet sich die Seite bis dahin nicht, gilt die Frage als nicht gezeigt.
const LOAD: Duration = Duration::from_secs(10);
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

pub(crate) struct Question {
    pub title: String,
    pub text: String,
    /// Aufklappbarer Bereich "Details".
    pub expanded: Option<String>,
    /// Ungekuerzter Text, steht sichtbar im Kasten darunter.
    pub full: Option<String>,
    pub yes: String,
    pub no: String,
}

enum Msg {
    /// Seite aufgebaut, Hoehe in CSS-Pixeln; die Antwort geht erst raus, wenn das Fenster zu sehen ist.
    Ready(f64, UriSchemeResponder),
    /// "Details" auf- oder zugeklappt.
    Size(f64),
    Answer(bool),
    /// Alt+F4.
    Closed,
    /// Fenster zerstoert oder Renderer abgestuerzt.
    Gone,
}

struct Open {
    label: String,
    token: String,
    data: String,
    tx: mpsc::Sender<Msg>,
}

static OPEN: Mutex<Option<Open>> = Mutex::new(None);
/// Eine Frage zur Zeit (Install und Entwickeln halten plugin_proc::ASK nicht).
static ONE: Mutex<()> = Mutex::new(());
static NEXT: AtomicU64 = AtomicU64::new(1);
/// Offene Dateidialoge: sie gehoeren dem Hauptfenster und halten es selbst gesperrt.
static PICKING: AtomicUsize = AtomicUsize::new(0);

pub(crate) fn is_open() -> bool {
    guard(&OPEN).is_some()
}

/// Raeumt auf jedem Weg auf. Reihenfolge: erst das Hauptfenster freigeben, sonst aktiviert Windows ein fremdes Programm.
struct Shown<R: Runtime> {
    main: Option<WebviewWindow<R>>,
    win: WebviewWindow<R>,
}

impl<R: Runtime> Drop for Shown<R> {
    fn drop(&mut self) {
        let mut open = guard(&OPEN);
        *open = None;
        if let Some(m) = self.main.as_ref().filter(|_| PICKING.load(Ordering::Relaxed) == 0) {
            let _ = m.set_enabled(true);
        }
        drop(open);
        let _ = self.win.destroy();
    }
}

/// Ja (true), Nein (false) oder Err: nicht gezeigt. Err erlaubt nichts und wird nie als Ablehnung gespeichert.
/// Blockiert: nie auf dem Haupt-Thread aufrufen.
pub(crate) fn ask<R: Runtime>(app: &AppHandle<R>, q: Question) -> Result<bool, String> {
    let _one = guard(&ONE);
    show(app, q).map_err(|e| tr!("Sicherheitsfrage konnte nicht angezeigt werden: {e}", "The security question could not be shown: {e}"))
}

fn show<R: Runtime>(app: &AppHandle<R>, q: Question) -> Result<bool, String> {
    let e = |e: tauri::Error| e.to_string();
    let main = app.get_webview_window("main");
    let theme = main.as_ref().and_then(|m| m.theme().ok()).unwrap_or(tauri::Theme::Light);
    let dark = theme == tauri::Theme::Dark;
    // Platz in logischen Pixeln; minimiert meldet das Hauptfenster 0, dann zaehlt seine Mindestgroesse.
    let room = main.as_ref().and_then(|m| Some(m.inner_size().ok()?.to_logical::<f64>(m.scale_factor().ok()?)));
    let (max_w, max_h) = room.map_or((504.0, 344.0), |s| ((s.width - 16.0).max(504.0), (s.height - 16.0).max(344.0)));
    // Verkleinert die App, bleibt die Frage trotzdem lesbar.
    let zoom = zoom().max(1.0);
    // Im Tray oder minimiert: dann braucht die Frage einen eigenen Eintrag in der Taskleiste.
    let away = main.as_ref().is_some_and(|m| m.is_minimized().unwrap_or(false) || !m.is_visible().unwrap_or(true));
    let wide = q.expanded.is_some() || q.full.is_some();
    let width = (if wide { 448.0_f64 } else { 384.0 } * zoom).min(max_w);

    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| e.to_string())?;
    let token: String = b.iter().map(|x| format!("{x:02x}")).collect();
    let label = format!("ask-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let data = json!({
        "token": token, "dark": dark, "title": q.title, "text": q.text, "expanded": q.expanded, "full": q.full, "yes": q.yes, "no": q.no,
        "close": tr!("Schließen", "Close"), "more": tr!("Details", "Details"), "lang": tr!("de", "en"),
    })
    .to_string();
    let (tx, rx) = mpsc::channel();
    let mut open = guard(&OPEN);
    // macOS: auch ein Dateidialog ist ein Blatt am Hauptfenster, ein zweites reihte sich dahinter ein und bliebe nach der Antwort haengen.
    while cfg!(target_os = "macos") && PICKING.load(Ordering::Relaxed) > 0 {
        drop(open);
        std::thread::sleep(Duration::from_millis(100));
        open = guard(&OPEN);
    }
    *open = Some(Open { label: label.clone(), token, data, tx: tx.clone() });
    drop(open);

    let url = tauri::Url::parse("ask://localhost/").map_err(|e| e.to_string())?;
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::CustomProtocol(url))
        .title("L'Atelier de Claude")
        .inner_size(width, max_h)
        .decorations(false)
        .shadow(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .skip_taskbar(!away)
        .visible(false)
        .focused(false)
        // Ohne eigenes Thema setzte das neue Webview das gemeinsame Profil auf das Systemthema, auch fuer die App.
        .theme(Some(theme))
        .disable_drag_drop_handler();
    if let Some(m) = &main {
        builder = match builder.parent(m) {
            Ok(b) => b,
            Err(err) => {
                *guard(&OPEN) = None;
                return Err(e(err));
            }
        };
    }
    let win = builder.build().inspect_err(|_| *guard(&OPEN) = None).map_err(e)?;
    let shown = Shown { main, win };
    let win = &shown.win;
    watch(win, tx)?;
    if let Some(m) = &shown.main {
        m.set_enabled(false).map_err(e)?;
    }
    let _ = win.set_zoom(zoom);

    // Hoehe an den Inhalt, mittig ueber dem Hauptfenster.
    let place = |css: f64| -> tauri::Result<()> {
        let size = tauri::LogicalSize::new(width, (css * zoom).ceil().min(max_h));
        win.set_size(size)?;
        match &shown.main {
            Some(m) if !m.is_minimized()? => {
                let (at, outer, own) = (m.outer_position()?, m.outer_size()?, size.to_physical::<i32>(m.scale_factor()?));
                win.set_position(tauri::PhysicalPosition::new(at.x + (outer.width as i32 - own.width) / 2, at.y + (outer.height as i32 - own.height) / 2))
            }
            _ => win.center(),
        }
    };
    let mut since: Option<Instant> = None;
    loop {
        let msg = match since {
            Some(_) => rx.recv().map_err(|e| e.to_string())?,
            None => rx.recv_timeout(LOAD).map_err(|_| tr!("Fenster lädt nicht", "window does not load"))?,
        };
        let locked = since.is_none_or(|t| t.elapsed() < LOCK);
        match msg {
            Msg::Ready(h, responder) => {
                place(h).map_err(e)?;
                // Nur nach vorn holen, wenn die App vorn ist; sonst ohne Aktivieren zeigen und in der Taskleiste melden.
                let front = shown.main.as_ref().is_none_or(foreground);
                // tao nimmt focused(false) nach dem Anlegen zurueck, show() aktivierte also auch aus dem Hintergrund
                // (Windows laesst das zu, sobald der Nutzer kurz ruht).
                if !front {
                    let _ = win.set_focusable(false);
                }
                win.show().map_err(e)?;
                #[cfg(target_os = "macos")]
                if let Some(m) = &shown.main {
                    above_sheet(m, win).map_err(e)?;
                }
                if !front {
                    let _ = win.set_focusable(true);
                }
                if away {
                    list_in_taskbar(win);
                }
                if front {
                    let _ = win.set_focus();
                } else if let Some(w) = shown.main.as_ref().filter(|_| !away) {
                    let _ = w.request_user_attention(Some(tauri::UserAttentionType::Informational));
                }
                since.get_or_insert_with(Instant::now);
                responder.respond(reply(b"".to_vec(), "text/plain"));
            }
            Msg::Size(h) => place(h).map_err(e)?,
            Msg::Answer(yes) if since.is_some() && !(yes && locked) => return Ok(yes),
            Msg::Closed if !locked => return Ok(false),
            Msg::Gone => return Err(tr!("Fenster wurde geschlossen", "window was closed")),
            _ => {}
        }
    }
}

/// set_enabled(false) haengt auf macOS ein Blatt ans Hauptfenster, das ueber dessen Kindfenstern liegt und der Frage die Klicks
/// naehme: die Frage wird darum Kind des Blatts.
#[cfg(target_os = "macos")]
fn above_sheet<R: Runtime>(main: &WebviewWindow<R>, win: &WebviewWindow<R>) -> tauri::Result<()> {
    use objc2::{msg_send, runtime::AnyObject};
    let (main, ask) = (main.clone(), win.clone());
    win.run_on_main_thread(move || {
        let (Ok(main), Ok(ask)) = (main.ns_window(), ask.ns_window()) else { return };
        let (main, ask) = (main.cast::<AnyObject>(), ask.cast::<AnyObject>());
        // SAFETY: Haupt-Thread; beide NSWindow leben, tauri hat sie eben herausgegeben. 1 = NSWindowAbove.
        unsafe {
            let sheet: *mut AnyObject = msg_send![main, attachedSheet];
            if !sheet.is_null() {
                let _: () = msg_send![main, removeChildWindow: ask];
                let _: () = msg_send![sheet, addChildWindow: ask, ordered: 1isize];
            }
        }
    })
}

#[cfg(windows)]
fn foreground<R: Runtime>(_: &WebviewWindow<R>) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    let mut pid = 0;
    // SAFETY: beide Aufrufe nehmen auch ein leeres oder veraltetes HWND an.
    unsafe { GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid)) };
    // Nicht main.is_focused(): den Tastaturfokus hat das Webview-Kindfenster.
    pid == std::process::id()
}

#[cfg(not(windows))]
fn foreground<R: Runtime>(main: &WebviewWindow<R>) -> bool {
    main.is_focused().unwrap_or(false)
}

/// Eintrag in der Taskleiste, der auf sich aufmerksam macht. Windows: ein Fenster mit Besitzer bekommt ihn nur ueber WS_EX_APPWINDOW, und die Leiste liest
/// den Stil beim Zeigen; tao schreibt ihn bei show() neu, darum erst danach.
/// Blinken selbst: request_user_attention laesst es aus, wenn die Frage das aktive Fenster ihres Threads ist.
#[cfg(windows)]
fn list_in_taskbar<R: Runtime>(win: &WebviewWindow<R>) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        FlashWindowEx, GetWindowLongPtrW, SetWindowLongPtrW, ShowWindow, FLASHWINFO, FLASHW_TRAY, GWL_EXSTYLE, SW_HIDE, SW_SHOWNA, WS_EX_APPWINDOW,
    };
    let Ok(h) = win.hwnd() else { return };
    let h = HWND(h.0);
    // SAFETY: h gehoert dem eben gezeigten, noch lebenden Fenster.
    unsafe {
        SetWindowLongPtrW(h, GWL_EXSTYLE, GetWindowLongPtrW(h, GWL_EXSTYLE) | WS_EX_APPWINDOW.0 as isize);
        let _ = ShowWindow(h, SW_HIDE);
        let _ = ShowWindow(h, SW_SHOWNA);
        let _ = FlashWindowEx(&FLASHWINFO { cbSize: size_of::<FLASHWINFO>() as u32, hwnd: h, dwFlags: FLASHW_TRAY, uCount: 4, dwTimeout: 0 });
    }
}

#[cfg(not(windows))]
fn list_in_taskbar<R: Runtime>(win: &WebviewWindow<R>) {
    let _ = win.set_skip_taskbar(false);
    let _ = win.request_user_attention(Some(tauri::UserAttentionType::Informational));
}

/// Stuerzt der Renderer ab, bliebe ein leeres Fenster stehen: das zaehlt als nicht gezeigt.
// shortcut: nur Windows (WebView2); macOS/Linux merken es erst, wenn das Fenster zugeht.
fn watch<R: Runtime>(win: &WebviewWindow<R>, tx: mpsc::Sender<Msg>) -> Result<(), String> {
    #[cfg(windows)]
    win.with_webview(move |wv| unsafe {
        use webview2_com::ProcessFailedEventHandler;
        let gone = tx.clone();
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, _| {
            let _ = gone.send(Msg::Gone);
            Ok(())
        }));
        let mut token = 0;
        if wv.controller().CoreWebView2().and_then(|c| c.add_ProcessFailed(&handler, &mut token)).is_err() {
            let _ = tx.send(Msg::Gone);
        }
    })
    .map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    let _ = (win, tx);
    Ok(())
}

/// Fenstereignisse aller Fenster ausser "main" (lib.rs).
pub(crate) fn window_event<R: Runtime>(window: &tauri::Window<R>, event: &WindowEvent) {
    let msg = match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            Msg::Closed
        }
        WindowEvent::Destroyed => Msg::Gone,
        _ => return,
    };
    if let Some(o) = guard(&OPEN).as_ref().filter(|o| o.label == window.label()) {
        let _ = o.tx.send(msg);
    }
}

/// Aus dem Tray zurueckgeholt: die Frage wieder nach vorn, das Hauptfenster ist gesperrt.
pub(crate) fn raise<R: Runtime>(app: &AppHandle<R>) {
    let label = guard(&OPEN).as_ref().map(|o| o.label.clone());
    if let Some(w) = label.and_then(|l| app.get_webview_window(&l)).filter(|w| w.is_visible().unwrap_or(false)) {
        let _ = w.set_focus();
    }
}

/// Nur die eigene Seite darf im Fragefenster laden.
pub(crate) fn own(url: &tauri::Url) -> bool {
    url.scheme() == "ask" || url.host_str() == Some("ask.localhost")
}

fn reply(body: Vec<u8>, content_type: &'static str) -> Response<Vec<u8>> {
    let mut res = Response::new(body);
    let head = res.headers_mut();
    head.insert(header::CONTENT_TYPE, header::HeaderValue::from_static(content_type));
    head.insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    head.insert(header::CONTENT_SECURITY_POLICY, header::HeaderValue::from_static(CSP));
    res
}

fn param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|p| p.strip_prefix(key)?.strip_prefix('='))
}

/// Handler fuer `register_asynchronous_uri_scheme_protocol("ask", ...)`. `label`: das anfragende Webview.
pub(crate) fn serve(label: &str, req: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let guard = guard(&OPEN);
    let Some(open) = guard.as_ref().filter(|o| o.label == label) else {
        return responder.respond(status(StatusCode::FORBIDDEN));
    };
    let path = req.uri().path();
    if req.method() == Method::GET {
        return responder.respond(match path {
            "/" => reply(include_bytes!("ask/page.html").to_vec(), "text/html; charset=utf-8"),
            "/ask.js" => reply(include_bytes!("ask/ask.js").to_vec(), "text/javascript"),
            "/ask.css" => reply(include_bytes!("ask/ask.css").to_vec(), "text/css"),
            "/q" => reply(open.data.clone().into_bytes(), "application/json"),
            _ => status(StatusCode::NOT_FOUND),
        });
    }
    let query = req.uri().query().unwrap_or_default();
    if req.method() != Method::POST || param(query, "t") != Some(&open.token) {
        return responder.respond(status(StatusCode::FORBIDDEN));
    }
    let height = param(query, "h").and_then(|h| h.parse::<f64>().ok()).filter(|h| h.is_finite() && *h > 0.0);
    let msg = match (path, height) {
        ("/ready", Some(h)) => {
            let _ = open.tx.send(Msg::Ready(h, responder));
            return;
        }
        ("/size", Some(h)) => Msg::Size(h),
        ("/yes", _) => Msg::Answer(true),
        ("/no", _) => Msg::Answer(false),
        _ => return responder.respond(status(StatusCode::NOT_FOUND)),
    };
    let _ = open.tx.send(msg);
    responder.respond(reply(Vec::new(), "text/plain"));
}

// ---------- Dateidialoge ----------
// Eigenes Command statt dialog:allow-open: waehrend einer Frage geht keiner auf.

#[derive(serde::Deserialize)]
pub struct Filter {
    name: String,
    extensions: Vec<String>,
}

#[tauri::command]
pub async fn pick_path(window: tauri::Window, title: String, directory: Option<bool>, default_path: Option<PathBuf>, filters: Option<Vec<Filter>>) -> Result<Option<String>, String> {
    {
        let open = guard(&OPEN);
        if open.is_some() {
            return Ok(None);
        }
        PICKING.fetch_add(1, Ordering::Relaxed);
    }
    let mut dialog = window.dialog().file().set_title(title);
    #[cfg(any(windows, target_os = "macos"))]
    {
        dialog = dialog.set_parent(&window);
    }
    if let Some(p) = default_path {
        // Windows will Backslashes (tauri#8074).
        let p: PathBuf = p.components().collect();
        dialog = match (p.is_dir(), p.parent(), p.file_name()) {
            (false, Some(up), Some(name)) => dialog.set_directory(up).set_file_name(name.to_string_lossy()),
            _ => dialog.set_directory(p),
        };
    }
    for f in filters.unwrap_or_default() {
        let extensions: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
        dialog = dialog.add_filter(f.name, &extensions);
    }
    let picked = if directory == Some(true) { dialog.blocking_pick_folder() } else { dialog.blocking_pick_file() };
    // Der Dialog gibt beim Schliessen seinen Besitzer wieder frei, auch wenn inzwischen eine Frage offen ist.
    let open = guard(&OPEN);
    if PICKING.fetch_sub(1, Ordering::Relaxed) == 1 {
        let _ = window.set_enabled(open.is_none());
    }
    drop(open);
    picked.map(|p| p.simplified().into_path().map(|p| p.to_string_lossy().into_owned()).map_err(|e| e.to_string())).transpose()
}

// ---------- Fensterbefehle der App ----------
// Die core-Rechte dafuer nehmen ein beliebiges Label: damit liesse sich das Fragefenster schliessen, verschieben oder zoomen.

static ZOOM: AtomicU64 = AtomicU64::new(100);

fn zoom() -> f64 {
    ZOOM.load(Ordering::Relaxed) as f64 / 100.0
}

#[tauri::command]
pub fn window_zoom(webview: tauri::WebviewWindow, factor: f64) -> Result<(), String> {
    // Grenzen wie zoom.ts.
    let factor = factor.clamp(0.5, 2.0);
    ZOOM.store((factor * 100.0).round() as u64, Ordering::Relaxed);
    webview.set_zoom(factor).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn window_op(window: tauri::Window, op: String) -> Result<(), String> {
    // Minimieren nimmt die Frage mit, Verschieben und Maximieren gehen bei gesperrtem Fenster ohnehin niemanden an.
    if is_open() && matches!(op.as_str(), "minimize" | "maximize" | "drag") {
        return Ok(());
    }
    match op.as_str() {
        "minimize" => window.minimize(),
        "maximize" if window.is_maximized().unwrap_or(false) => window.unmaximize(),
        "maximize" => window.maximize(),
        "drag" => window.start_dragging(),
        "close" => window.close(),
        "attention" => window.request_user_attention(Some(tauri::UserAttentionType::Informational)),
        _ => return Err(format!("unknown op: {op}")),
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn window_theme(window: tauri::Window, theme: Option<tauri::Theme>) -> Result<(), String> {
    window.set_theme(theme).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn window_badge(window: tauri::Window, count: Option<i64>) -> Result<(), String> {
    window.set_badge_count(count).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn parameter_exakt() {
        let q = "t=abc&h=12.5";
        assert_eq!((super::param(q, "t"), super::param(q, "h"), super::param("tt=1", "t")), (Some("abc"), Some("12.5"), None));
    }
}
