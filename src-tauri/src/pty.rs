//! Terminal in der App: je Session ein PTY (ConPTY unter Windows), Output roh als Event ans Frontend.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::Mutex;

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};

struct Session {
    // Unterscheidet eine neue Session mit gleicher id von der alten, deren Waiter noch auslaeuft.
    gen: u64,
    // Eingaben gehen an einen eigenen Writer-Thread: liest das Kind nicht, blockiert sonst write_all
    // samt Map-Lock und Main-Thread die ganze App. Der Channel haelt die Reihenfolge der Tasten.
    input: Sender<Vec<u8>>,
    master: Box<dyn MasterPty + Send>,
    // Das Child selbst gehoert dem Waiter-Thread (wait() blockiert).
    killer: Box<dyn ChildKiller + Send + Sync>,
    // claude_login (unter Windows jede Session): pid der Shell, um beim Stoppen den ganzen Prozessbaum zu treffen
    // (npm -> node; claude -> MCP-Server mit eigener versteckter Konsole, die ClosePseudoConsole nicht erreicht).
    tree: Option<u32>,
    // Eigene Env beim Start; /btw-Fork (claude_btw) braucht dieselbe, sonst trifft er den Prompt-Cache nicht.
    env: Vec<(String, String)>,
}

impl Session {
    fn kill(&mut self) {
        // Vor dem Kill des Elternprozesses, sonst findet taskkill die Kinder nicht mehr.
        #[cfg(windows)]
        if let Some(pid) = self.tree {
            let _ = crate::quiet("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).status();
        }
        // Gruppe der Shell (nach setsid ist pid auch die Gruppe) und die im Vordergrund des PTY: eine interaktive
        // Shell gibt dem Kommando eine eigene. Erst SIGHUP, und wer das ignoriert, bekommt nach 1 s SIGKILL.
        // ponytail: `kill` als Prozess statt libc::kill, spart die direkte Abhaengigkeit; blockiert hoechstens 1 s.
        #[cfg(unix)]
        if let Some(pid) = self.tree {
            let mut groups = vec![pid as i32];
            groups.extend(self.master.process_group_leader());
            groups.retain(|g| *g > 1);
            groups.dedup();
            let signal = |sig: &str| {
                let sent = |g: &i32| {
                    std::process::Command::new("kill")
                        .args([sig, "--", &format!("-{g}")])
                        .stderr(std::process::Stdio::null())
                        .status()
                        .is_ok_and(|s| s.success())
                };
                groups.iter().filter(|g| sent(g)).count()
            };
            signal("-HUP");
            for _ in 0..10 {
                if signal("-0") == 0 {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            signal("-KILL");
        }
        let _ = self.killer.kill();
    }
}

// ponytail: ein Lock fuer alle Sessions, pro-Session-Locks falls viele Terminals parallel schreiben.
#[derive(Default)]
pub struct Ptys(Mutex<HashMap<String, Session>>);

static NEXT_GEN: AtomicU64 = AtomicU64::new(0);

impl Ptys {
    // Threads duerfen nicht paniken (panic = "abort"), also Poisoning schlucken.
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Session>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Running sessions; quitting asks first when there are any.
    pub fn count(&self) -> usize {
        self.lock().len()
    }

    /// Beim Beenden: sonst ueberleben Shell und claude die App.
    pub fn close_all(&self) {
        let sessions: Vec<Session> = self.lock().drain().map(|(_, s)| s).collect();
        for mut s in sessions {
            s.kill();
            // Drop schliesst die Pseudo-Konsole und reisst angehaengte Prozesse mit.
        }
    }
}

/// id landet im Eventnamen, darum nur ein sicherer Zeichensatz.
pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Pfade als Strings, damit die Windows-Logik auch auf macOS testbar bleibt.
fn join(dir: &str, file: &str) -> String {
    format!("{}\\{}", dir.trim_end_matches(['\\', '/']), file)
}

fn parent(dir: &str) -> Option<&str> {
    dir.trim_end_matches(['\\', '/'])
        .rsplit_once(['\\', '/'])
        .map(|(p, _)| p)
}

/// Fallback ohne $SHELL: Standard-Shell des Systems.
pub(crate) const UNIX_SHELL: &str = if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/bash" };

/// Welche Shell `claude` startet: die eigene ocui-sh (`own`, liegt neben der App) mit --only-claude, danach nimmt
/// das Terminal nur weitere claude-Befehle an. Unix ueber $SHELL als Login-Shell (PATH, Env), Pfad in $OCUI_SH.
/// Ohne ocui-sh nur claude selbst, danach endet das Terminal (Windows ueber Git-Bash, pwsh, cmd).
/// `settings`: claude bekommt `--settings` aus $OPEN_CLAUDE_SETTINGS (Shell expandiert, kein Quoting).
/// `resume`: earlier session to continue (`--resume`); only hex and `-` (checked in pty_open), safe in every shell.
/// ocui-sh reads it from $OPEN_CLAUDE_RESUME itself.
/// `flag`: start flag of a permission mode from mode_flag; ocui-sh reads it from $OPEN_CLAUDE_FLAG.
fn shell(
    windows: bool,
    own: &str,
    settings: bool,
    resume: Option<&str>,
    flag: Option<&str>,
    env: impl Fn(&str) -> Option<String>,
    exists: impl Fn(&str) -> bool,
) -> (String, Vec<String>) {
    let tail = resume.map(|r| format!(" --resume {r}")).unwrap_or_default() + &flag.map(|f| format!(" {f}")).unwrap_or_default();
    let claude = format!("{}{tail}", if settings { "claude --settings \"$OPEN_CLAUDE_SETTINGS\"" } else { "claude" });
    if !windows {
        let sh = env("SHELL")
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| UNIX_SHELL.into());
        // Login-Shell nur fuer PATH und Env; "$OCUI_SH" in Quotes geht in sh, zsh, bash und fish.
        let rest = if exists(own) { "exec \"$OCUI_SH\" --only-claude".to_string() } else { format!("exec {claude}") };
        return (sh, vec!["-lic".into(), rest]);
    }
    // ocui-sh startet claude selbst, danach ihre REPL.
    if exists(own) {
        return (own.into(), vec!["--only-claude".into()]);
    }

    let path = env("PATH").unwrap_or_default();
    let on_path = |exe: &str| {
        path.split(';')
            .filter(|d| !d.trim().is_empty())
            .map(|d| join(d, exe))
            .find(|p| exists(p))
    };

    let mut bash = Vec::new();
    if let Some(pf) = env("ProgramFiles") {
        bash.push(join(&pf, "Git\\bin\\bash.exe"));
    }
    if let Some(la) = env("LOCALAPPDATA") {
        bash.push(join(&la, "Programs\\Git\\bin\\bash.exe"));
    }
    // <Git>\cmd\git.exe oder <Git>\mingw64\bin\git.exe -> <Git>\bin\bash.exe
    if let Some(git) = on_path("git.exe") {
        let dir = parent(&git);
        let up1 = dir.and_then(parent);
        let up2 = up1.and_then(parent);
        bash.extend([up1, up2].into_iter().flatten().map(|g| join(g, "bin\\bash.exe")));
    }
    if let Some(b) = bash.into_iter().find(|b| exists(b)) {
        return (b, vec!["-lic".into(), format!("exec {claude}")]);
    }

    if let Some(pwsh) = on_path("pwsh.exe") {
        let claude = if settings { "claude --settings $env:OPEN_CLAUDE_SETTINGS" } else { "claude" };
        return (pwsh, vec!["-Command".into(), format!("{claude}{tail}")]);
    }
    // ponytail: cmd ohne --settings (Pfad mit Leerzeichen nicht sauber quotebar), Theme bleibt dann wie gewaehlt.
    ("cmd.exe".into(), vec!["/c".into(), format!("claude{tail}")])
}

/// Start flag for a permission mode that Shift+Tab may not reach; only these ever reach the command line.
fn mode_flag(mode: &str) -> Option<&'static str> {
    match mode {
        "bypassPermissions" => Some("--dangerously-skip-permissions"),
        "dontAsk" => Some("--permission-mode dontAsk"),
        _ => None,
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn pty_open(
    app: AppHandle,
    ptys: State<'_, Ptys>,
    ides: State<'_, crate::ide::Ides>,
    id: String,
    cwd: String,
    cols: u16,
    rows: u16,
    theme: String,
    dirs: Option<Vec<String>>,
    resume: Option<String>,
    mode: Option<String>,
    out: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    // Session id from the Verlauf panel: never let anything else reach the command line.
    let resume = resume.filter(|r| !r.is_empty());
    if resume.as_ref().is_some_and(|r| !r.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')) {
        return Err(tr!("Ungueltige Sitzung", "Invalid session"));
    }
    // Restart into a permission mode (ClaudeBar): unknown names never reach the command line.
    let flag = match mode.filter(|m| !m.is_empty()) {
        Some(m) => Some(mode_flag(&m).ok_or_else(|| tr!("Ungueltiger Modus: {m}", "Invalid mode: {m}"))?),
        None => None,
    };
    // Repo-Gruppe: weitere Repos, die claude neben cwd kennt und bearbeiten darf. Nur vorhandene Ordner.
    let extra: Vec<String> = dirs
        .unwrap_or_default()
        .into_iter()
        .filter(|d| Path::new(d).is_dir() && d != &cwd)
        .collect();
    // ocui-sh liegt neben der Exe: dev target/debug, installiert packt tauri build alle Bins
    // des Pakets mit ein. Fehlt es, greift die Fallback-Shell.
    let own = std::env::current_exe()
        .map(|e| e.with_file_name(format!("ocui-sh{}", std::env::consts::EXE_SUFFIX)))
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let settings = session_settings(&app, &theme, &extra).map(|p| p.to_string_lossy().into_owned());
    let (program, args) =
        shell(cfg!(windows), &own, settings.is_some(), resume.as_deref(), flag, |k| std::env::var(k).ok(), |p| Path::new(p).is_file());
    let dirs = mod_dirs(&app);
    // Ordner vorher sicher anlegen; geht das nicht (fremder Besitzer), laeuft die Sitzung ohne Panel.
    let panel = crate::activity::ensure_panel_dir()
        .map_err(|e| eprintln!("Panel-Ordner: {e}"))
        .ok()
        .map(|_| crate::activity::panel_file(&id).to_string_lossy().into_owned());
    let mut env: Vec<_> = dirs.iter().map(|d| ("CLAUDE_CODE_PLUGIN_DIRS", d.as_str())).collect();
    // Extra Claude account: its own config folder (login), shared parts are linked to ~/.claude.
    // Errors stop the session: starting it silently on another account would be worse.
    let account = crate::accounts::active_dir(&app)?.map(|d| d.to_string_lossy().into_owned());
    if let Some(a) = &account {
        env.push(("CLAUDE_CONFIG_DIR", a));
    }
    // Die Mod schreibt ihre Session-Daten dorthin, das App-Panel liest sie.
    if let Some(p) = &panel {
        env.push(("OPEN_CLAUDE_PANEL", p));
    }
    if let Some(s) = &settings {
        env.push(("OPEN_CLAUDE_SETTINGS", s));
    }
    if let Some(r) = &resume {
        env.push(("OPEN_CLAUDE_RESUME", r));
    }
    if let Some(f) = flag {
        env.push(("OPEN_CLAUDE_FLAG", f));
    }
    // Unix: the login shell execs ocui-sh from here (see shell).
    env.push(("OCUI_SH", &own));
    // ocui-sh is its own binary without l10n state: refusal messages follow the UI language.
    if crate::l10n::en() {
        env.push(("OCUI_LANG", "en"));
    }
    // CLAUDE.md der weiteren Repos mitladen, damit claude deren Regeln und Aufbau kennt.
    if !extra.is_empty() {
        env.push(("CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD", "1"));
    }
    // IDE-Anbindung und MCP-Server; ohne laeuft claude trotzdem.
    let ide = crate::ide::start(&app, &ides, &id, &cwd).unwrap_or_default();
    env.extend(ide.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    // claude geht auch zu 127.0.0.1 ueber HTTP(S)_PROXY, wenn no_proxy es nicht ausnimmt.
    let no_proxy = no_proxy(std::env::var("NO_PROXY").or_else(|_| std::env::var("no_proxy")).ok());
    if !ide.is_empty() {
        env.push(("NO_PROXY", &no_proxy));
        env.push(("no_proxy", &no_proxy));
    }
    // Fullscreen-Layout: nur dort dockt das /panel-Pane.
    env.push(("CLAUDE_CODE_NO_FLICKER", "1"));
    // Long turns (big outputs, long thinking without bytes) hit claude's 3-10 min defaults and show up as
    // connection errors. 30 min = the byte watchdog's cap; the user's own env or settings.json still win.
    for k in ["API_TIMEOUT_MS", "CLAUDE_STREAM_IDLE_TIMEOUT_MS", "CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS"] {
        if std::env::var_os(k).is_none() {
            env.push((k, "1800000"));
        }
    }
    spawn(app, &ptys, id, &cwd, &program, args, cols, rows, &env, false, out)
}

fn no_proxy(prev: Option<String>) -> String {
    match prev.filter(|p| !p.trim().is_empty()) {
        Some(p) => format!("{p},127.0.0.1,localhost"),
        None => "127.0.0.1,localhost".into(),
    }
}

/// subagentStatusLine: je Agent-Task eine Zeile mit leerem content; claude blendet solche Zeilen unter dem
/// Prompt aus (die Agents zeigt das Panel). Bekommt die Tasks als kompaktes JSON auf stdin; ueberzaehlige
/// ids (z. B. die der Session) ignoriert claude. Unter Windows laeuft es in der Git-Bash von Claude Code.
const HIDE_AGENTS: &str = r#"grep -o '"id":"[^"]*"' | sed 's/^/{/; s/$/,"content":""}/'"#;

/// Settings-Datei fuer diese Session per `--settings`: Agent-Zeilen aus (HIDE_AGENTS) und, hat der User ein
/// Open-Claude-Theme gewaehlt, das nicht zum App-Modus passt, das passende (/config nimmt keine Custom-Themes).
/// `dirs` (Repo-Gruppe) werden zusaetzliche Arbeitsordner wie bei --add-dir; claude nennt sie im Systemprompt.
fn session_settings(app: &AppHandle, mode: &str, dirs: &[String]) -> Option<PathBuf> {
    let user = std::fs::read_to_string(crate::activity::config_dir().join("settings.json")).ok();
    let user: Option<serde_json::Value> = user.and_then(|u| serde_json::from_str(&u).ok());
    let text = settings_json(mode, user.as_ref(), dirs);
    // Je Gruppe eine eigene Datei, sonst teilen sich alle Sitzungen eines Modus eine.
    let name = if dirs.is_empty() {
        format!("session-{mode}.json")
    } else {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        dirs.hash(&mut h);
        format!("session-{mode}-{:016x}.json", h.finish())
    };
    let p = app.path().app_data_dir().ok()?.join(name);
    if std::fs::read_to_string(&p).ok().as_deref() != Some(&text) {
        std::fs::create_dir_all(p.parent()?).ok()?;
        std::fs::write(&p, text).ok()?;
    }
    Some(p)
}

fn settings_json(mode: &str, user: Option<&serde_json::Value>, dirs: &[String]) -> String {
    let mut settings = serde_json::json!({ "subagentStatusLine": { "type": "command", "command": HIDE_AGENTS } });
    if let Some(want) = user.and_then(|u| u.get("theme")?.as_str()).and_then(|t| theme_for(t, mode)) {
        settings["theme"] = want.into();
    }
    if !dirs.is_empty() {
        settings["permissions"] = serde_json::json!({ "additionalDirectories": dirs });
    }
    settings.to_string()
}

/// Nur zwischen den eigenen Themes wechseln; wer etwas anderes gewaehlt hat (auch auto), bleibt dabei.
fn theme_for(cur: &str, mode: &str) -> Option<&'static str> {
    let want = match mode {
        "light" => "custom:atelier:atelier-light",
        "dark" => "custom:atelier:atelier",
        _ => return None,
    };
    (cur.starts_with("custom:atelier:atelier") && cur != want).then_some(want)
}

/// Doku und Vorlage des Skills build-plugin, aus ihrer einzigen Quelle im Repo. ref/ bildet die Repo-Pfade
/// nach, damit die relativen Links der Seiten ohne Umschreiben stimmen. SKILL.md haengt sie per @ an.
macro_rules! ref_file {
    ($path:literal) => {
        (concat!("skills/build-plugin/ref/", $path), include_str!(concat!("../../", $path)))
    };
}

/// Dateien der eingebauten Mod (Test mod_files_vollstaendig prueft, dass keine fehlt).
const FILES: &[(&str, &str)] = &[
    (".claude-plugin/plugin.json", include_str!("../mods/atelier/.claude-plugin/plugin.json")),
    ("hooks/hooks.json", include_str!("../mods/atelier/hooks/hooks.json")),
    ("skills/smart-tests/SKILL.md", include_str!("../mods/atelier/skills/smart-tests/SKILL.md")),
    ("skills/workflow-templates/SKILL.md", include_str!("../mods/atelier/skills/workflow-templates/SKILL.md")),
    ("skills/forge-pr/SKILL.md", include_str!("../mods/atelier/skills/forge-pr/SKILL.md")),
    ("skills/build-plugin/SKILL.md", include_str!("../mods/atelier/skills/build-plugin/SKILL.md")),
    ref_file!("src/lib/plugins/atelier-editor.d.ts"),
    ref_file!("docs/plugins/README.md"),
    ref_file!("docs/plugins/quickstart.md"),
    ref_file!("docs/plugins/tutorial-markdown.md"),
    ref_file!("docs/plugins/manifest.md"),
    ref_file!("docs/plugins/contributions.md"),
    ref_file!("docs/plugins/panels.md"),
    ref_file!("docs/plugins/languages-vsix.md"),
    ref_file!("docs/plugins/permissions.md"),
    ref_file!("docs/plugins/publishing.md"),
    ref_file!("docs/plugins/examples/markdown-preview/manifest.json"),
    ref_file!("docs/plugins/examples/markdown-preview/main.js"),
    ref_file!("docs/plugins/template/manifest.json"),
    ref_file!("docs/plugins/template/main.js"),
    ref_file!("docs/plugins/template/jsconfig.json"),
    ref_file!("docs/plugins/template/atelier-editor.d.ts"),
    ref_file!("docs/plugins/template/manifest.schema.json"),
    ("hooks/register.tsx", include_str!("../mods/atelier/hooks/register.tsx")),
    ("types/index.d.ts", include_str!("../mods/atelier/types/index.d.ts")),
    ("themes/atelier.json", include_str!("../mods/atelier/themes/atelier.json")),
    ("themes/atelier-light.json", include_str!("../mods/atelier/themes/atelier-light.json")),
];

/// Eingebaute Mod. Debug: Quellordner direkt (Hot-Reload), geschrieben wird dort nur ref/ (gitignored). Release: eingebettet und nach
/// app_data_dir geschrieben, weil claude in jeden Mod-Ordner .claude-plugin/types/ schreibt
/// und das signierte .app-Bundle dabei kaputt ginge.
pub(crate) fn builtin_mod(app: &AppHandle) -> Option<PathBuf> {
    let debug = cfg!(debug_assertions);
    let dir = if debug { Path::new(env!("CARGO_MANIFEST_DIR")).join("mods/atelier") } else { app.path().app_data_dir().ok()?.join("mods/atelier") };
    // shortcut: a page removed from docs/plugins stays in an old ref/ folder; delete ref/ first if that ever matters.
    // Debug: the other files are the sources themselves, writing them would undo edits made since the build.
    for (rel, text) in FILES.iter().filter(|(rel, _)| !debug || rel.contains("/ref/")) {
        let p = dir.join(rel);
        // Nur bei Aenderung schreiben, sonst laedt claude die Mod bei jedem Terminal neu.
        if std::fs::read_to_string(&p).ok().as_deref() != Some(text) {
            std::fs::create_dir_all(p.parent()?).ok()?;
            std::fs::write(&p, text).ok()?;
        }
    }
    Some(dir)
}

/// CLAUDE_CODE_PLUGIN_DIRS fuer claude: eingebaute und installierte Mods.
pub(crate) fn mod_dirs(app: &AppHandle) -> Option<String> {
    let mods = crate::skills::mods(&crate::skills::mods_dir()).into_iter().map(|m| m.path.into());
    plugin_dirs(std::env::var("CLAUDE_CODE_PLUGIN_DIRS").ok(), builtin_mod(app).into_iter().chain(mods))
}

/// Mod-Ordner hinter einen schon gesetzten Wert haengen; ohne Mods None (Env bleibt wie geerbt).
/// Geerbte Ordner mit dem Namen einer eigenen Mod fallen weg: aus einer Open-Claude-Sitzung gestartet
/// (z. B. tauri dev) stuende die Mod sonst doppelt drin, samt doppelter Themes und Skills.
fn plugin_dirs(prev: Option<String>, mods: impl Iterator<Item = std::path::PathBuf>) -> Option<String> {
    let mods: Vec<_> = mods.collect();
    if mods.is_empty() {
        return None;
    }
    let prev = prev.unwrap_or_default();
    // shortcut: also drops the pre-rename mod dir name (an Atelier <= 1.5 session would load both), drop after 1.6
    let own = |p: &Path| p.file_name().is_some_and(|n| n == "open-claude") || mods.iter().any(|m| m.file_name() == p.file_name());
    let all = std::env::split_paths(&prev).filter(|p| !p.as_os_str().is_empty() && !own(p)).chain(mods.iter().cloned());
    std::env::join_paths(all).ok().map(|s| s.to_string_lossy().into_owned())
}

/// `claude auth login` in einer PTY: oeffnet die Anmeldung im Browser, fragt evtl. nach einem Code. Ausgabe kommt
/// wie beim Terminal ueber `out`, das Ende als pty-exit:<id>.
/// `account`: config folder of that account ("" = standard ~/.claude); `email` pre-fills the login page (renew).
#[tauri::command]
pub fn claude_login(
    app: AppHandle,
    ptys: State<'_, Ptys>,
    id: String,
    account: Option<String>,
    email: Option<String>,
    out: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    let claude = crate::deps::claude_bin().ok_or_else(|| tr!("claude nicht gefunden", "claude not found"))?;
    let home = crate::skills::home();
    let dir = crate::accounts::dir_for(&app, account.as_deref().unwrap_or(""))?.map(|d| d.to_string_lossy().into_owned());
    let mut args = vec!["auth".to_string(), "login".into()];
    if let Some(e) = email.filter(|e| !e.is_empty()) {
        if !crate::accounts::email_ok(&e) {
            return Err(tr!("Ungültige E-Mail", "Invalid email"));
        }
        args.extend(["--email".into(), e]);
    }
    let env: Vec<(&str, &str)> = dir.iter().map(|d| ("CLAUDE_CONFIG_DIR", d.as_str())).collect();
    spawn(app, &ptys, id, &home.to_string_lossy(), &claude.to_string_lossy(), args, 100, 30, &env, true, out)
}

/// Env-Marker einer umgebenden Claude-Session, die ein gestartetes claude nicht erben darf (siehe spawn).
pub(crate) const MARKERS: [&str; 12] = [
    "NO_COLOR",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDECODE",
    "AI_AGENT",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
];

/// Programm in einem neuen PTY starten: Output roh ueber `out`, Ende als Event pty-exit:<id>. tree: siehe Session.
#[allow(clippy::too_many_arguments)]
fn spawn(
    app: AppHandle,
    ptys: &Ptys,
    id: String,
    cwd: &str,
    program: &str,
    args: Vec<String>,
    cols: u16,
    rows: u16,
    env: &[(&str, &str)],
    tree: bool,
    out: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    if !valid_id(&id) {
        return Err(tr!("Ungueltige Terminal-id: {id}", "Invalid terminal id: {id}"));
    }
    if !Path::new(cwd).is_dir() {
        return Err(tr!("Ordner nicht gefunden: {cwd}", "Folder not found: {cwd}"));
    }
    if ptys.lock().contains_key(&id) {
        return Err(tr!("Terminal laeuft schon: {id}", "Terminal already running: {id}"));
    }

    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| tr!("PTY konnte nicht geoeffnet werden: {e}", "PTY could not be opened: {e}"))?;

    let (exe, pre) = crate::native(program);
    let mut cmd = CommandBuilder::new(exe);
    cmd.args(pre);
    cmd.args(args);
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    for (k, v) in env {
        cmd.env(k, v);
    }

    // Aus einer Claude-Session gestartet (z. B. tauri dev) erben wir deren Marker;
    // das claude im Terminal haelt sich dann fuer einen Sub-Agent: keine Farben, kein Transcript.
    // NO_COLOR setzt Claude Code fuer seine Tool-Shells; ein Terminal soll trotzdem Farben zeigen.
    for key in MARKERS {
        cmd.env_remove(key);
    }

    // Sonst laufen claude und git im Terminal gegen unsere gebuendelten Bibliotheken.
    crate::unbundle_env(|key, val| match val {
        Some(v) => cmd.env(key, v),
        None => cmd.env_remove(key),
    });

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| tr!("Shell konnte nicht gestartet werden: {e}", "Shell could not be started: {e}"))?;
    // Unix: sonst haelt die App selbst den Slave offen und der Reader sieht nie EOF.
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|e| tr!("PTY-Fehler: {e}", "PTY error: {e}"))?;
    let input = spawn_writer(pair.master.take_writer().map_err(|e| tr!("PTY-Fehler: {e}", "PTY error: {e}"))?);

    let gen = NEXT_GEN.fetch_add(1, Ordering::Relaxed);
    ptys.lock().insert(
        id.clone(),
        Session {
            gen,
            input,
            master: pair.master,
            killer: child.clone_killer(),
            tree: child.process_id().filter(|_| tree || cfg!(windows)),
            env: env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
        },
    );

    // Nur Claude-Terminals (nicht claude_login): laufendes Zeichnen zaehlt fuer den Wach-Halt als "arbeitet".
    let claude = (!tree).then(|| id.clone());
    let shared = id.clone();
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                // Roh als Bytes: read() kann mitten in einer UTF-8-Sequenz enden.
                Ok(n) => {
                    if let Some(c) = &claude {
                        crate::awake::output(c);
                    }
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    std::thread::spawn(move || {
        let mut last = std::time::Instant::now();
        while let Some(chunk) = batch(&rx, last) {
            crate::share::output(&shared, &chunk);
            let _ = out.send(InvokeResponseBody::Raw(chunk));
            last = std::time::Instant::now();
        }
    });

    // Exit am Prozess erkennen, nicht am Reader: ConPTY schliesst die Pipe erst bei
    // ClosePseudoConsole (Drop des Masters). wait() raeumt unter Unix auch den Zombie ab.
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code());
        let Some(ptys) = app.try_state::<Ptys>() else { return };
        let mut map = ptys.lock();
        // Nach pty_close (oder bei neuer Session gleicher id) kein Exit melden.
        if map.get(&id).is_none_or(|s| s.gen != gen) {
            return;
        }
        let s = map.remove(&id);
        drop(map);
        // Master ausserhalb des Locks droppen, ClosePseudoConsole kann blockieren.
        drop(s);
        let _ = app.emit(&format!("pty-exit:{id}"), code);
    });
    Ok(())
}

/// Naechstes Paket fuer das Frontend; None, wenn der Reader fertig ist. Ein PTY liefert unter macOS hoechstens
/// ~1 KB je read(); einzeln kostet jede Nachricht im Webview mehr als ihr Inhalt. Darum: nach einer Pause
/// (`last` = letztes Senden, Tastenecho) sofort, im laufenden Strom bis zu 4 ms bzw. 256 KB sammeln.
fn batch(rx: &std::sync::mpsc::Receiver<Vec<u8>>, last: std::time::Instant) -> Option<Vec<u8>> {
    use std::time::{Duration, Instant};
    let mut chunk = rx.recv().ok()?;
    let idle = last.elapsed() > Duration::from_millis(16);
    let until = Instant::now() + Duration::from_millis(4);
    while chunk.len() < 256 << 10 {
        let next = match rx.try_recv() {
            Ok(b) => b,
            Err(_) if idle => break,
            Err(_) => match rx.recv_timeout(until.saturating_duration_since(Instant::now())) {
                Ok(b) => b,
                Err(_) => break,
            },
        };
        chunk.extend_from_slice(&next);
    }
    Some(chunk)
}

/// Endet, wenn die Session (Sender) wegfaellt oder das Schreiben scheitert; dann meldet send den Fehler.
fn spawn_writer(mut w: Box<dyn Write + Send>) -> Sender<Vec<u8>> {
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        for b in rx {
            if w.write_all(&b).and_then(|_| w.flush()).is_err() {
                break;
            }
        }
    });
    tx
}

pub(crate) fn write(ptys: &Ptys, id: &str, data: String) -> Result<(), String> {
    let map = ptys.lock();
    let Some(s) = map.get(id) else {
        drop(map);
        // Gast-Sitzung: Tasten gehen an den Host (share.rs).
        return crate::share::input(id, data).unwrap_or_else(|| Err(tr!("Kein Terminal: {id}", "No terminal: {id}")));
    };
    s.input.send(data.into_bytes()).map_err(|_| tr!("Schreiben fehlgeschlagen: Terminal nimmt keine Eingabe mehr an", "Write failed: terminal no longer accepts input"))
}

#[tauri::command]
pub fn pty_write(ptys: State<'_, Ptys>, id: String, data: String) -> Result<(), String> {
    write(&ptys, &id, data)
}

#[tauri::command]
pub fn pty_resize(ptys: State<'_, Ptys>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let map = ptys.lock();
    let s = map.get(&id).ok_or_else(|| tr!("Kein Terminal: {id}", "No terminal: {id}"))?;
    s.master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| tr!("Resize fehlgeschlagen: {e}", "Resize failed: {e}"))?;
    crate::share::resized(&id, cols, rows);
    Ok(())
}

/// Aktuelle Groesse (cols, rows), fuer Gaeste einer geteilten Sitzung.
pub(crate) fn size(ptys: &Ptys, id: &str) -> Option<(u16, u16)> {
    let s = ptys.lock().get(id)?.master.get_size().ok()?;
    Some((s.cols, s.rows))
}

/// Nebenfrage wie /btw, aber mit Antwort im Panel: claude -p als Fork der Session `sid`, ohne eigenes Transkript.
/// Gleiche Env und Settings wie das Terminal `id`, damit der Fork den Prompt-Cache der Session trifft (sonst
/// ~0,35 $ statt ~0,03 $ je Frage). Nur Lesen per PreToolUse-Hook: --tools, --disallowedTools und deny-Regeln
/// aendern die Tool-Liste und damit den Cache-Praefix.
#[tauri::command]
pub async fn claude_btw(ptys: State<'_, Ptys>, id: String, cwd: String, sid: String, question: String) -> Result<String, String> {
    if !valid_id(&sid) {
        return Err(tr!("Ungueltige Session-id: {sid}", "Invalid session id: {sid}"));
    }
    let env = ptys.lock().get(&id).map(|s| s.env.clone()).ok_or_else(|| tr!("Sitzung laeuft nicht", "Session is not running"))?;
    let bin = crate::deps::claude_bin().ok_or_else(|| tr!("claude nicht gefunden", "claude not found"))?;
    crate::git::blocking(move || {
        let get = |k: &str| env.iter().find(|(key, _)| key == k).map(|(_, v)| v.as_str());
        let mut settings: serde_json::Value = get("OPEN_CLAUDE_SETTINGS")
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|t| serde_json::from_str(&t).ok())
            .filter(serde_json::Value::is_object)
            .unwrap_or_else(|| serde_json::json!({}));
        settings["hooks"] = serde_json::json!({ "PreToolUse": [{
            "matcher": "^(?!(Read|Grep|Glob|ToolSearch|WebFetch|WebSearch)$).*",
            "hooks": [{ "type": "command", "command": "echo \"btw: nur lesen\" >&2; exit 2" }]
        }]});
        // Datei statt JSON-Argument: claude.cmd laeuft unter Windows ueber cmd.exe, das Anfuehrungszeichen zerlegt.
        let file = crate::activity::panel_file(&id).with_extension("btw");
        std::fs::write(&file, settings.to_string()).map_err(|e| format!("btw-Settings: {e}"))?;
        let mut cmd = crate::quiet(&bin.to_string_lossy());
        cmd.args(["-p", "--resume", &sid, "--fork-session", "--no-session-persistence"])
            .args(["--permission-mode", "dontAsk", "--output-format", "json", "--settings"])
            .arg(&file)
            .arg("--")
            .arg(&question)
            .current_dir(&cwd)
            .stdin(std::process::Stdio::null());
        for key in MARKERS {
            cmd.env_remove(key);
        }
        // Ohne Panel-Datei: die Mod schriebe sonst die Werte des Forks ins Panel der Session.
        for (k, v) in env.iter().filter(|(k, _)| k != "OPEN_CLAUDE_PANEL") {
            cmd.env(k, v);
        }
        let o = cmd.output().map_err(|e| tr!("claude konnte nicht gestartet werden: {e}", "claude could not be started: {e}"))?;
        let out: serde_json::Value = serde_json::from_slice(&o.stdout).map_err(|_| {
            let err = String::from_utf8_lossy(&o.stderr);
            format!("claude: {}", if err.trim().is_empty() { tr!("keine Antwort", "no response") } else { err.trim().to_string() })
        })?;
        let text = out.get("result").and_then(serde_json::Value::as_str).unwrap_or_default().to_string();
        if out.get("is_error").and_then(serde_json::Value::as_bool) == Some(true) {
            return Err(if text.is_empty() { tr!("claude meldet einen Fehler", "claude reports an error") } else { text });
        }
        Ok(text)
    })
    .await
}

/// Async: kill() wartet bis zu 1 s, ein Sync-Command liefe auf dem Main-Thread und froere die UI ein.
#[tauri::command]
pub async fn pty_close(ptys: State<'_, Ptys>, ides: State<'_, crate::ide::Ides>, id: String) -> Result<(), String> {
    ides.stop(&id);
    crate::awake::forget(&id);
    crate::share::stop(&id);
    // Auch wenn der Prozess schon selbst endete (dann fehlt der Eintrag).
    if valid_id(&id) {
        let _ = std::fs::remove_file(crate::activity::panel_file(&id));
        let _ = std::fs::remove_file(crate::activity::panel_file(&id).with_extension("cmd"));
        let _ = std::fs::remove_file(crate::activity::panel_file(&id).with_extension("btw"));
    }
    let Some(mut s) = ptys.lock().remove(&id) else { return Ok(()) };
    crate::git::blocking(move || {
        s.kill();
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::{mode_flag, plugin_dirs, shell, theme_for, valid_id, UNIX_SHELL};

    /// Jede Datei der Mod muss in FILES stehen, sonst fehlt sie im Release.
    #[test]
    fn mod_files_vollstaendig() {
        fn walk(dir: &std::path::Path, root: &std::path::Path, out: &mut Vec<String>) {
            for e in std::fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                let rel = p.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
                // Nicht ausgeliefert: von claude erzeugte Typen, Tests, Dev-tsconfig (erbt aus den Typen).
                let skip = [".DS_Store", "node_modules"].contains(&&*e.file_name().to_string_lossy());
                if skip || ["tests", ".claude-plugin/types", "tsconfig.json", "skills/build-plugin/ref"].contains(&rel.as_str()) {
                    continue;
                }
                if p.is_dir() { walk(&p, root, out) } else { out.push(rel) }
            }
        }
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("mods/atelier");
        let mut found = Vec::new();
        walk(&root, &root, &mut found);
        let missing: Vec<_> = found.iter().filter(|f| !super::FILES.iter().any(|(r, _)| r == f)).collect();
        assert!(missing.is_empty(), "nicht in FILES (pty.rs): {missing:?}");

        // Jede Seite und Vorlagendatei aus docs/plugins gehoert in ref/ des Skills build-plugin.
        let docs = root.join("../../../docs/plugins");
        let mut found = Vec::new();
        walk(&docs, &docs, &mut found);
        assert!(found.len() > 1, "docs/plugins nicht gefunden");
        let missing: Vec<_> = found.iter().filter(|f| !super::FILES.iter().any(|(r, _)| *r == format!("skills/build-plugin/ref/docs/plugins/{f}"))).collect();
        assert!(missing.is_empty(), "docs/plugins nicht in FILES (pty.rs): {missing:?}");

        // Lesen aus ref/ fragt den Nutzer (liegt ausserhalb des Projekts), per @ haengt claude die Seiten ohne Frage an.
        // Anfuehrungszeichen: ohne sie bricht der Pfad am Leerzeichen ("Application Support").
        let skill = std::fs::read_to_string(root.join("skills/build-plugin/SKILL.md")).unwrap();
        let attached: Vec<_> = skill.lines().filter_map(|l| l.strip_prefix("@\"${CLAUDE_SKILL_DIR}/")?.strip_suffix('"')).collect();
        for rel in &attached {
            assert!(super::FILES.iter().any(|(r, _)| *r == format!("skills/build-plugin/{rel}")), "SKILL.md haengt an, was nicht in FILES steht: {rel}");
        }
        for page in found.iter().filter(|f| f.ends_with(".md") && *f != "README.md") {
            assert!(attached.contains(&format!("ref/docs/plugins/{page}").as_str()), "Seite nicht in SKILL.md angehaengt: {page}");
        }
    }

    /// Lasttest: 16 MB an ein Kind, das nie liest (sleep), duerfen weder den Aufrufer noch den Map-Lock
    /// noch eine zweite Session aufhalten.
    #[cfg(unix)]
    #[test]
    fn blockierender_writer_haelt_nichts_auf() {
        use super::{spawn_writer, write, Ptys, Session};
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::Read;
        use std::time::{Duration, Instant};
        let open = |prog: &str, args: &[&str]| {
            let pair = native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
            let mut cmd = CommandBuilder::new(prog);
            cmd.args(args);
            let child = pair.slave.spawn_command(cmd).unwrap();
            drop(pair.slave);
            let reader = pair.master.try_clone_reader().unwrap();
            let input = spawn_writer(pair.master.take_writer().unwrap());
            (Session { gen: 0, input, master: pair.master, killer: child.clone_killer(), tree: None, env: vec![] }, reader)
        };
        let ptys = Ptys::default();
        // Roh wie claude: sonst verwirft die Zeilendisziplin ueberzaehlige Bytes, statt zu blockieren.
        let (a, _ra) = open("sh", &["-c", "stty raw -echo; sleep 30"]);
        let (b, mut rb) = open("cat", &[]);
        ptys.lock().insert("a".into(), a);
        ptys.lock().insert("b".into(), b);

        let t = Instant::now();
        write(&ptys, "a", "x".repeat(8 << 20)).unwrap();
        write(&ptys, "a", "y".repeat(8 << 20)).unwrap();
        let sent = t.elapsed();
        let t = Instant::now();
        drop(ptys.lock());
        let locked = t.elapsed();
        write(&ptys, "b", "hallo\n".into()).unwrap();
        let mut got = Vec::new();
        let mut buf = [0u8; 256];
        let t = Instant::now();
        while !String::from_utf8_lossy(&got).contains("hallo") && t.elapsed() < Duration::from_secs(5) {
            let n = rb.read(&mut buf).unwrap();
            got.extend_from_slice(&buf[..n]);
        }
        eprintln!("16 MB an blockiertes Kind: {sent:?}, Lock danach: {locked:?}, zweite Session: {:?}", t.elapsed());
        assert!(String::from_utf8_lossy(&got).contains("hallo"));
        assert!(sent < Duration::from_millis(500) && locked < Duration::from_millis(50));
        for (_, mut s) in ptys.lock().drain() {
            let _ = s.killer.kill();
        }
    }

    #[test]
    fn batch_sammelt_nur_was_ansteht() {
        use super::batch;
        use std::time::{Duration, Instant};
        let (tx, rx) = std::sync::mpsc::channel();
        let idle = Instant::now() - Duration::from_secs(1);
        // Tastenecho nach einer Pause: sofort, ohne die 4 ms abzuwarten
        tx.send(b"a".to_vec()).unwrap();
        let t = Instant::now();
        assert_eq!(batch(&rx, idle).unwrap(), b"a");
        assert!(t.elapsed() < Duration::from_millis(2));
        // Was schon ansteht, geht als ein Paket raus
        for c in [b"ab".to_vec(), vec![b'x'; 2000], b"cd".to_vec()] {
            tx.send(c).unwrap();
        }
        assert_eq!(batch(&rx, idle).unwrap().len(), 2004);
        // Im Strom (gerade gesendet): Nachzuegler innerhalb von 4 ms kommen mit
        let late = tx.clone();
        let start = Instant::now();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1));
            late.send(b"b".to_vec()).unwrap();
            Instant::now()
        });
        tx.send(b"a".to_vec()).unwrap();
        let got = batch(&rx, Instant::now()).unwrap();
        let sent = t.join().unwrap();
        // CI runners (Windows timer 15 ms, busy macOS) can wake the sender after the window: then "b" is
        // really late and must come with the next batch instead.
        if got == b"a" {
            assert!(sent.duration_since(start) >= Duration::from_millis(4), "b kam rechtzeitig, fehlt aber");
            assert_eq!(batch(&rx, Instant::now()).unwrap(), b"b");
        } else {
            assert_eq!(got, b"ab");
        }
        // Obergrenze 256 KB, Rest im naechsten Paket
        for _ in 0..60 {
            tx.send(vec![0; 8192]).unwrap();
        }
        let first = batch(&rx, idle).unwrap().len();
        assert!((256 << 10..(256 << 10) + 8192).contains(&first), "{first}");
        assert_eq!(first + batch(&rx, idle).unwrap().len(), 60 * 8192);
        drop(tx);
        assert!(batch(&rx, idle).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn agent_zeilen_mit_leerem_content() {
        use super::HIDE_AGENTS;
        use std::io::Write;
        let mut sh = std::process::Command::new("sh")
            .args(["-c", HIDE_AGENTS])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let input = r#"{"session_id":"s","tasks":[{"id":"a1","name":"x","status":"running"},{"id":"b-2","cwd":"/p"}]}"#;
        sh.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        let out = String::from_utf8(sh.wait_with_output().unwrap().stdout).unwrap();
        let lines: Vec<serde_json::Value> = out.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines, [serde_json::json!({"id": "a1", "content": ""}), serde_json::json!({"id": "b-2", "content": ""})]);
    }

    #[test]
    fn plugin_dirs_haengt_an() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let m = |v: &[&str]| v.iter().map(std::path::PathBuf::from).collect::<Vec<_>>().into_iter();
        assert_eq!(plugin_dirs(Some("/x".into()), m(&[])), None);
        assert_eq!(plugin_dirs(None, m(&["/a", "/b"])), Some(format!("/a{sep}/b")));
        assert_eq!(plugin_dirs(Some(String::new()), m(&["/a"])), Some("/a".into()));
        assert_eq!(plugin_dirs(Some(format!("/x{sep}/y")), m(&["/a"])), Some(format!("/x{sep}/y{sep}/a")));
        // Geerbte Release-Mod gleichen Namens wird durch die eigene ersetzt
        assert_eq!(plugin_dirs(Some(format!("/rel/atelier{sep}/x")), m(&["/dev/atelier"])), Some(format!("/x{sep}/dev/atelier")));
        // Mod dir from before the rename is dropped as well
        assert_eq!(plugin_dirs(Some(format!("/rel/open-claude{sep}/x")), m(&["/dev/atelier"])), Some(format!("/x{sep}/dev/atelier")));
    }

    fn run(windows: bool, env: &[(&str, &str)], files: &[&str]) -> (String, Vec<String>) {
        shell(
            windows,
            OWN,
            false,
            None,
            None,
            |k| env.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string()),
            |p| files.contains(&p),
        )
    }

    const WIN_ENV: &[(&str, &str)] = &[
        ("ProgramFiles", "C:\\Program Files"),
        ("LOCALAPPDATA", "C:\\Users\\m\\AppData\\Local"),
        ("PATH", "C:\\Windows;D:\\Tools\\Git\\cmd;C:\\ps"),
    ];

    const OWN: &str = "C:\\app\\ocui-sh.exe";

    #[test]
    fn eigene_shell_hat_vorrang() {
        let bash = "C:\\Program Files\\Git\\bin\\bash.exe";
        assert_eq!(run(true, WIN_ENV, &[OWN, bash]), (OWN.to_string(), vec!["--only-claude".to_string()]));
        // Unix: login shell for PATH, then ocui-sh from $OCUI_SH.
        assert_eq!(run(false, &[("SHELL", "/bin/zsh")], &[OWN]).1, ["-lic", "exec \"$OCUI_SH\" --only-claude"]);
    }

    #[test]
    fn windows_bevorzugt_git_bash_in_reihenfolge() {
        let pf = "C:\\Program Files\\Git\\bin\\bash.exe";
        let la = "C:\\Users\\m\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
        let git = "D:\\Tools\\Git\\cmd\\git.exe";
        let via_path = "D:\\Tools\\Git\\bin\\bash.exe";

        let (p, a) = run(true, WIN_ENV, &[pf, la, git, via_path]);
        assert_eq!(p, pf);
        assert_eq!(a, ["-lic", "exec claude"]);
        assert_eq!(run(true, WIN_ENV, &[la, git, via_path]).0, la);
        assert_eq!(run(true, WIN_ENV, &[git, via_path]).0, via_path);
        // git.exe unter mingw64\bin -> zwei Ebenen hoch.
        let env = [("PATH", "E:\\Git\\mingw64\\bin")];
        let files = ["E:\\Git\\mingw64\\bin\\git.exe", "E:\\Git\\bin\\bash.exe"];
        assert_eq!(run(true, &env, &files).0, "E:\\Git\\bin\\bash.exe");
    }

    #[test]
    fn windows_faellt_auf_pwsh_dann_cmd_zurueck() {
        let (p, a) = run(true, WIN_ENV, &["C:\\ps\\pwsh.exe"]);
        assert_eq!(p, "C:\\ps\\pwsh.exe");
        assert_eq!(a, ["-Command", "claude"]);
        // git ohne bash daneben zaehlt nicht.
        let (p, a) = run(true, WIN_ENV, &["D:\\Tools\\Git\\cmd\\git.exe"]);
        assert_eq!(p, "cmd.exe");
        assert_eq!(a, ["/c", "claude"]);
        assert_eq!(run(true, &[], &[]).0, "cmd.exe");
    }

    #[test]
    fn unix_nimmt_shell_sonst_bash() {
        let (p, a) = run(false, &[("SHELL", "/bin/zsh")], &[]);
        assert_eq!(p, "/bin/zsh");
        assert_eq!(a, ["-lic", "exec claude"]);
        assert_eq!(run(false, &[], &[]).0, UNIX_SHELL);
        assert_eq!(run(false, &[("SHELL", " ")], &[]).0, UNIX_SHELL);
    }

    #[test]
    fn settings_nur_mit_flag() {
        let s = |w| shell(w, OWN, true, None, None, |k| (k == "SHELL").then(|| "/bin/fish".into()), |p| p == "C:\\ps\\pwsh.exe" || p == OWN);
        let fallback = shell(false, OWN, true, None, None, |k| (k == "SHELL").then(|| "/bin/fish".into()), |_| false);
        assert_eq!(fallback.1, ["-lic", "exec claude --settings \"$OPEN_CLAUDE_SETTINGS\""]);
        let resumed = shell(false, OWN, true, Some("ab-12"), None, |_| None, |_| false);
        assert_eq!(resumed.1, ["-lic", "exec claude --settings \"$OPEN_CLAUDE_SETTINGS\" --resume ab-12"]);
        let cmd = shell(true, OWN, false, Some("ab-12"), mode_flag("bypassPermissions"), |_| None, |_| false);
        assert_eq!(cmd.1, ["/c", "claude --resume ab-12 --dangerously-skip-permissions"]);
        assert_eq!(mode_flag("dontAsk"), Some("--permission-mode dontAsk"));
        assert_eq!(mode_flag("x; rm -rf ~"), None);
        // ocui-sh liest die Env selbst.
        assert_eq!(s(true).0, OWN);
    }

    #[test]
    fn gruppe_als_zusatzordner() {
        let v: serde_json::Value = serde_json::from_str(&super::settings_json("dark", None, &["/w/api".into()])).unwrap();
        assert_eq!(v["permissions"]["additionalDirectories"], serde_json::json!(["/w/api"]));
        let v: serde_json::Value = serde_json::from_str(&super::settings_json("dark", None, &[])).unwrap();
        assert!(v.get("permissions").is_none());
    }

    #[test]
    fn theme_nur_zwischen_eigenen() {
        assert_eq!(theme_for("custom:atelier:atelier", "light"), Some("custom:atelier:atelier-light"));
        assert_eq!(theme_for("custom:atelier:atelier-light", "dark"), Some("custom:atelier:atelier"));
        assert_eq!(theme_for("custom:atelier:atelier", "dark"), None);
        assert_eq!(theme_for("auto", "light"), None);
        assert_eq!(theme_for("dark", "light"), None);
        assert_eq!(theme_for("custom:atelier:atelier", "system"), None);
    }

    #[test]
    fn id_nur_sichere_zeichen() {
        assert!(valid_id("repo_1-a"));
        assert!(!valid_id(""));
        assert!(!valid_id("a:b"));
        assert!(!valid_id("a/b"));
        assert!(!valid_id("ä"));
    }
}
