<script lang="ts">
  import { cn } from "$lib/utils";
  import { onMount, untrack } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import { getVersion } from "@tauri-apps/api/app";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { getCurrentWebview } from "@tauri-apps/api/webview";
  import { homeDir } from "@tauri-apps/api/path";
  import { settings, type Store } from "$lib/settings";
  import { enable, disable, isEnabled } from "@tauri-apps/plugin-autostart";
  import { relaunch } from "@tauri-apps/plugin-process";

  import { Badge, Button, ConfirmDialog, Dialog, IconButton, Segmented, TextButton, menuContent, menuItem } from "$lib/atelier-ui";
  import { answer, confirm, confirming } from "$lib/confirm.svelte";
  import { pasted } from "$lib/pasteimg.svelte";
  import GitBranchIcon from "@lucide/svelte/icons/git-branch";
  import MinusIcon from "@lucide/svelte/icons/minus";
  import SquareIcon from "@lucide/svelte/icons/square";
  import XIcon from "@lucide/svelte/icons/x";
  import type { RepoGroup } from "$lib/components/GroupDialog.svelte";
  import ProjectList, { ROW_VIEWS, isUnity, reveal } from "$lib/components/start/ProjectList.svelte";
  import ClaudeAccountsDialog from "$lib/components/ClaudeAccountsDialog.svelte";
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import ClaudeSettingsDialog from "$lib/components/ClaudeSettingsDialog.svelte";
  import SettingsDialog from "$lib/components/SettingsDialog.svelte";
  import ThemeEditor from "$lib/components/theme/ThemeEditor.svelte";
  import { themeEditor } from "$lib/themes.svelte";
  import { exts, ignoreRecs, initExtensions, loadRecs, pendingRecs } from "$lib/extensions.svelte";
  import { initPlugins, plugins } from "$lib/plugins/host.svelte";
  import PluginDialogs from "$lib/components/editor/PluginDialogs.svelte";
  import { DropdownMenu } from "bits-ui";
  import Notice from "$lib/components/Notice.svelte";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import { clampZoom, zoomKey, zoomStep } from "$lib/zoom";
  import { installDrag, installLinkLock, installZoomGestures, windowOp } from "$lib/shell";
  import { DEPS, checkUpdate, installDeps, installUpdateCheck, loadMissing, updates } from "$lib/updates.svelte";
  import HelpDialog from "$lib/components/shell/HelpDialog.svelte";
  import IdleAmongUs from "$lib/components/IdleAmongUs.svelte";
  import Terminal from "$lib/components/Terminal.svelte";
  import ClaudeBar from "$lib/components/ClaudeBar.svelte";
  import ActivityPanel from "$lib/components/ActivityPanel.svelte";
  import SessionTabs, { type TabGroupView } from "$lib/components/SessionTabs.svelte";
  import Splitter, { stored } from "$lib/components/Splitter.svelte";
  import GitView from "$lib/components/git/GitView.svelte";
  import EditorView from "$lib/components/editor/EditorView.svelte";
  import { isDirty, open as openFile } from "$lib/editor.svelte";
  import { claudeTarget, ide, listenIde } from "$lib/ide.svelte";
  import { listenAgent } from "$lib/agent.svelte";
  import { restarter, safeMode } from "$lib/safemode";
  import { initDev } from "$lib/plugins/dev.svelte";
  import { listen } from "@tauri-apps/api/event";
  import IdeDiff from "$lib/components/IdeDiff.svelte";
  import { editorDirty } from "$lib/files";
  import FileCodeIcon from "@lucide/svelte/icons/file-code";
  import RotateCcwIcon from "@lucide/svelte/icons/rotate-ccw";
  import CloneDialog from "$lib/components/git/CloneDialog.svelte";
  import CreateDialog from "$lib/components/git/CreateDialog.svelte";
  import RootDialog from "$lib/components/RootDialog.svelte";
  import AccountsDialog from "$lib/components/git/AccountsDialog.svelte";
  import type { Account } from "$lib/git";
  import ProfilesDialog from "$lib/components/skills/ProfilesDialog.svelte";
  import SkillsDialog from "$lib/components/skills/SkillsDialog.svelte";
  import { VIEW_OPEN, back, closeSession, endSession, join, launch, launchGroup, nav, openEdit, openSessionTab, switchRepo } from "$lib/nav.svelte";
  import { notices } from "$lib/notices.svelte";
  import { isFree, projects, rescan, split, type Cache } from "$lib/projects.svelte";
  import { loadSkills, saveProfiles, setProjectSkills, skillState } from "$lib/projectskills.svelte";
  import { baseName, installPoll, pollTitles, renameSession, restartSession, resumeSession, sessionOf, sessions } from "$lib/sessions.svelte";
  import DownloadIcon from "@lucide/svelte/icons/download";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import PackageIcon from "@lucide/svelte/icons/package";
  import ShareDialog from "$lib/components/ShareDialog.svelte";
  import JoinDialog from "$lib/components/JoinDialog.svelte";
  import { shares } from "$lib/share.svelte";
  import { LANG, t } from "$lib/i18n";

  // raw: die Store-Instanz nicht proxien; null bis onMount geladen hat.
  let store = $state.raw<Store>(null!);
  let home = $state("");
  let help = $state(false);
  let autostart = $state(false);
  let tray = $state(true);
  // Zugeklappt wach, nur solange Claude arbeitet (src-tauri/src/awake.rs); Standard aus.
  let lidAwake = $state(false);
  // Among-Us-Easteregg: rate ist der Faktor auf die Wartezeiten (groesser = seltener).
  let amongUs = $state({ on: true, rate: 1, volume: 1 });
  let list = $state<ReturnType<typeof ProjectList>>();
  // sendToClaude (Kontextmenues "An Claude") schreibt in die Projekt-Sitzung.
  claudeTarget.find = (p) => sessionOf(p)?.id;
  const activeSession = $derived(sessions.activeSession);
  $effect(() => {
    const s = activeSession;
    if (s && !s.group && !s.guest) sessions.lastShown[s.repo.path] = s.id;
  });
  // Aktivitaets-Panel rechts neben dem Terminal: Breite und offen/zu ueberleben den Neustart.
  let sideW = $state(stored("term.side", 360));
  let side = $state(stored("term.side.open", 1) === 1);
  function toggleSide() {
    side = !side;
    try {
      localStorage.setItem("term.side.open", side ? "1" : "0");
    } catch {}
  }
  // Bild aus dem Terminal zeigt das Panel; dafuer muss es offen sein.
  $effect(() => {
    if (pasted.req && !side) untrack(toggleSide);
  });
  // Empfehlungen des Projekts im Editor (nie automatisch installiert).
  $effect(() => {
    loadRecs(nav.editRepo?.path ?? "");
  });
  let recText = $state("");
  $effect(() => {
    const n = pendingRecs().length;
    recText = !n || exts.recs.ignored ? "" : n === 1 ? t("Dieses Projekt empfiehlt eine Erweiterung") : t("Dieses Projekt empfiehlt {n} Erweiterungen", { n });
  });
  $effect(() => {
    if (nav.view === "term") nav.groupFrom = activeSession?.group ? activeSession.id : null;
    else if (nav.view === "list") nav.groupFrom = null;
  });
  // Rust fragt vor dem Beenden nach, solange irgendwo ungespeicherte Aenderungen liegen.
  $effect(() => {
    editorDirty(isDirty()).catch(() => {});
  });
  let cloneOpen = $state(false);
  let createOpen = $state(false);
  let accountsOpen = $state(false);
  let shareOpen = $state(false);
  let joinOpen = $state(false);
  let accounts = $state<Account[]>([]);
  let profilesOpen = $state(false);
  let skillsOpen = $state(false);
  let claudeOpen = $state(false);
  let claudeAccountsOpen = $state(false);
  let settingsOpen = $state(false);

  // Nie ein Dialog ueber einem Dialog: ein Unterdialog (Konten, Profile, Hilfe …) ersetzt den aufrufenden und
  // gibt beim Schliessen an ihn zurueck, wie eine Unterseite.
  type Sub = "accounts" | "claudeAccounts" | "claude" | "profiles" | "help";
  let returnTo = $state.raw<{ sub: Sub; reopen: () => void } | null>(null);
  const subOpen = (s: Sub) =>
    ({ accounts: accountsOpen, claudeAccounts: claudeAccountsOpen, claude: claudeOpen, profiles: profilesOpen, help })[s];
  function openSub(sub: Sub, from: "settings" | "clone" | "create") {
    if (from === "settings") settingsOpen = false;
    else if (from === "clone") cloneOpen = false;
    else createOpen = false;
    if (sub === "accounts") accountsOpen = true;
    else if (sub === "claudeAccounts") claudeAccountsOpen = true;
    else if (sub === "claude") claudeOpen = true;
    else if (sub === "profiles") profilesOpen = true;
    else help = true;
    returnTo = {
      sub,
      reopen: () => (from === "settings" ? (settingsOpen = true) : from === "clone" ? (cloneOpen = true) : (createOpen = true)),
    };
  }
  $effect(() => {
    if (!returnTo || subOpen(returnTo.sub)) return;
    const { reopen } = returnTo;
    returnTo = null;
    reopen();
  });
  async function toggleAutostart() {
    try {
      await (autostart ? disable() : enable());
      autostart = await isEnabled();
    } catch (e) {
      notices.notice = String(e);
    }
  }

  const lidNote = () =>
    mac
    ? t("Kein Admin-Passwort nötig; der normale Ruhezustand bleibt unverändert.")
    : navigator.userAgent.includes("Windows")
      ? t("Ändert solange die Deckel-Aktion des Energieplans. Auf Geräten mit Modern Standby unzuverlässig; danach schläft er erst nach der normalen Leerlaufzeit.")
      : t("Braucht systemd-logind; ob GNOME/KDE die Sperre beachten, ist nicht geprüft.");
  /** ask: aus den Einstellungen deren Inline-Rueckfrage, sonst der globale Dialog. */
  async function toggleLidAwake(ask = confirm) {
    const msg =
      t(
        "Der Laptop bleibt zugeklappt wach, solange eine Claude-Session gerade arbeitet (Display aus). Wartet Claude auf dich oder ist fertig, schläft er normal ein. In der Tasche kann er dabei heiß werden; unter 20 % Akku wird nicht wach gehalten.",
      ) +
      "\n\n" +
      lidNote();
    if (!lidAwake && !(await ask(msg, t("Einschalten"), t("Wach bei zugeklapptem Laptop?"), { tone: "default" }))) return;
    lidAwake = !lidAwake;
    await invoke("set_awake", { on: lidAwake });
    await store.set("lidAwake", lidAwake);
  }

  async function toggleTray() {
    tray = !tray;
    await invoke("set_tray", { on: tray });
    await store.set("tray", tray);
  }

  function saveAmongUs() {
    store.set("amongUs", $state.snapshot(amongUs));
  }

  // Maximiert-Zustand fuers Icon; aendert sich auch per Doppelklick auf die Titelleiste oder Win+Pfeil.
  let maximized = $state(false);
  // macOS: native Ampeln im Overlay-Titelbalken (tauri.macos.conf.json) statt eigener Knoepfe.
  const mac = navigator.userAgent.includes("Mac");
  const mod = mac ? "⌘" : t("Strg");
  // Im macOS-Vollbild sind die Ampeln weg, dann kein Platz dafuer freihalten.
  let fullscreen = $state(false);
  const lights = $derived(mac && !fullscreen);
  onMount(() => {
    const offDrag = installDrag();
    // Rust messages (errors, tray) in the UI language.
    invoke("set_lang", { lang: LANG }).catch(() => {});
    const win = getCurrentWindow();
    const sync = async () => {
      maximized = await win.isMaximized();
      fullscreen = await win.isFullscreen();
    };
    sync();
    const off = win.onResized(sync);
    return () => (offDrag(), off.then((f) => f()));
  });

  // Zoom in Prozent ueber den nativen Webview-Zoom: skaliert alle Ansichten und Dialoge gleich.
  let zoom = $state(100);
  function applyZoom(pct: number) {
    zoom = pct;
    invoke("window_zoom", { factor: pct / 100 }).catch(() => {});
  }
  function setZoom(dir: number) {
    applyZoom(zoomStep(zoom, dir));
    store?.set("zoom", zoom);
  }
  onMount(() => installZoomGestures(setZoom, mac));

  onMount(installLinkLock);

  let version = $state("");
  getVersion().then((v) => (version = v));
  onMount(installUpdateCheck);
  onMount(loadMissing);

  const sessionsLost = () =>
    sessions.list.length === 1 ? t("1 laufende Claude-Sitzung wird dabei beendet.") : t("{n} laufende Claude-Sitzungen werden dabei beendet.", { n: sessions.list.length });

  /** Ohne Tray beendet Schliessen die App (lib.rs, on_window_event); Rust fragt bei laufenden Sitzungen und ungespeicherten Dateien. */
  /**
   * byKey: per Esc ausgeloest; das beendet ohne Tray die App, darum immer hier fragen. Die native Rueckfrage in Rust
   * waehlt "Beenden" vor, ein zweites Enter beendete alle Sitzungen; hier hat Abbrechen den Fokus.
   */
  async function closeWindow(byKey = false) {
    // Mit Tray nur verstecken; window.close() ginge durch CloseRequested und beendete wie Alt+F4.
    if (tray) return void invoke("hide_window");
    if (!byKey) return void windowOp("close");
    const lost = [sessions.list.length ? sessionsLost() : "", isDirty() ? t("Ungespeicherte Änderungen im Editor gehen dabei verloren.") : ""].filter(Boolean);
    const message = [t("Esc schließt das Fenster und beendet die App."), ...lost].join(" ");
    if (await confirm(message, t("Beenden"), t("L'Atelier de Claude beenden?"))) await invoke("quit_now");
  }

  /** Ein Neustart laeuft an der Rueckfrage in Rust vorbei: hier fragen. */
  async function mayRestart(title: string, ask = confirm) {
    if (isDirty() && !(await ask(t("Ungespeicherte Änderungen im Editor gehen dabei verloren."), t("Neu starten"), title))) return false;
    return !sessions.list.length || (await ask(sessionsLost(), t("Neu starten"), title));
  }

  restarter.run = async (safe) => {
    if (await mayRestart(safe ? t("Ohne Erweiterungen neu starten?") : t("Normal neu starten?"))) await invoke("app_restart", { safe }).catch((e) => (notices.notice = String(e)));
  };

  async function installUpdate(ask = confirm) {
    if (!(await mayRestart(t("Update installieren?"), ask))) return;
    updates.updating = true;
    try {
      await updates.update!.download();
      // Windows: install() beendet die App per process::exit, RunEvent::Exit (Aufraeumen) liefe nicht.
      if (!mac) await invoke("before_update");
      await updates.update!.install();
      await relaunch();
    } catch (e) {
      notices.notice = String(e);
      updates.updating = false;
    }
  }

  onMount(async () => {
    store = settings;
    // Vor allem anderen, damit auch der Erststart-Dialog gezoomt ist.
    applyZoom(clampZoom(await store.get("zoom")));
    const saved = await store.get<string>("root");
    projects.root = saved ?? (await invoke<string>("default_root"));
    projects.extra = (await store.get<string[]>("extra")) ?? [];
    home = await homeDir();
    projects.pins = (await store.get<string[]>("pins")) ?? [];
    projects.repoGroups = (await store.get<RepoGroup[]>("repoGroups")) ?? [];
    accounts = (await store.get<Account[]>("accounts")) ?? [];
    // Not awaited: the extension scan must not delay the start.
    // Abgesichert laeuft die Plugin-Laufzeit gar nicht an: so bleiben auch Tabs und Panels der Erweiterungen gespeichert.
    initExtensions(store).finally(() => {
      if (safeMode) return void invoke("plugin_mcp_on", { ids: [] });
      initPlugins();
      initDev();
    });
    autostart = await isEnabled().catch(() => false);
    // Linux: Tray-Icons brauchen unter GNOME eine Erweiterung, ohne sie waere das versteckte Fenster weg.
    tray = (await store.get<boolean>("tray")) ?? !navigator.userAgent.includes("Linux");
    lidAwake = (await store.get<boolean>("lidAwake")) ?? false;
    // Meldung vom Aufraeumen nach einem Absturz kam vor diesem Listener: hier abholen.
    const awakeErr = await invoke<string | null>("set_awake", { on: lidAwake });
    if (awakeErr) notices.notice = awakeErr;
    amongUs = { ...amongUs, ...(await store.get<typeof amongUs>("amongUs")) };
    await loadSkills();
    await invoke("set_tray", { on: tray });

    // Erster Start: Dev-Ordner erst bestaetigen lassen, dann einlesen.
    if (saved == null) {
      setup = true;
      projects.scanning = false;
      return;
    }

    // Zuerst den letzten Stand zeigen, dann im Hintergrund frisch einlesen.
    const cached = await store.get<Cache>("cache");
    if (cached?.root === projects.root && cached.repos.length) {
      projects.repos = cached.repos;
      projects.scannedAt = cached.at;
      projects.fromCache = true;
      projects.scanning = false;
    }
    await rescan();
  });

  let setup = $state(false);
  let rootOpen = $state(false);

  async function chooseRoot(r: string) {
    projects.root = r;
    await store.set("root", projects.root);
    setup = rootOpen = false;
    projects.repos = [];
    await rescan();
  }


  const pickRoot = () => (rootOpen = true);

  onMount(() => installPoll(nav, openSessionTab));

  type ViewKey = keyof typeof VIEW_OPEN;
  const views = $derived(
    [
      ["Claude", "term", `Claude (${mod}+1)`, TerminalIcon],
      ...(isFree(nav.viewRepo) ? [] : [["Editor", "edit", `Editor (${mod}+2)`, FileCodeIcon] as const]),
      ...(nav.viewRepo?.path ? [["Git", "git", `Git (${mod}+3)`, GitBranchIcon] as const] : []),
    ] as const satisfies readonly (readonly [string, ViewKey, string, typeof TerminalIcon])[],
  );
  const tabView = $derived<TabGroupView[]>(
    sessions.tabGroups.map((g) => ({
      key: g.key,
      name: baseName(g.list[0]),
      layers: !!g.list[0].group,
      items: g.list.map((s) => ({ id: s.id, title: sessions.titles[s.id], state: sessions.tabs[s.id], banner: sessions.banners[s.id], rename: !s.guest })),
    })),
  );

  onMount(() => {
    const timer = setInterval(pollTitles, 4000);
    return () => clearInterval(timer);
  });
  // A project just got its second tab: titles right away, not only on the next round.
  $effect(() => {
    void sessions.tabGroups.filter((g) => g.list.length > 1).length;
    untrack(pollTitles);
  });

  // Beenden mit laufenden Sitzungen oder Ungespeichertem (lib.rs, on_window_event): eigener Dialog statt des nativen.
  onMount(() => {
    const off = listen<string>("quit-ask", async (e) => {
      if (await confirm(e.payload, t("Beenden"), t("L'Atelier de Claude beenden?"))) await invoke("quit_now");
    });
    return () => void off.then((f) => f());
  });

  // Wach-Halt nicht moeglich (Passwort abgebrochen, Richtlinie, kein logind): Rust hat ihn schon abgeschaltet.
  onMount(() => {
    const off = listen<string>("awake-error", (e) => {
      lidAwake = false;
      store?.set("lidAwake", false);
      notices.notice = e.payload;
    });
    return () => void off.then((f) => f());
  });

  // Claude (Tool open_file) zeigt eine Datei: Editor des Projekts oeffnen.
  onMount(() => {
    const off = listenIde(async (path, file, line) => {
      const repo = sessions.list.find((s) => s.repo.path === path)?.repo ?? projects.repos.find((r) => r.path === path);
      if (!repo) return;
      await openEdit(repo);
      if (nav.editRepo === repo) await openFile(repo.path, file, line);
    });
    return () => void off.then((f) => f());
  });
  // Claude's editor tools.
  onMount(() => {
    const off = listenAgent();
    return () => void off.then((f) => f());
  });

  // Esc gehoert offenen Dialogen/Menues. Die schliessen schon vor onKey, daher hier vorher nachsehen.
  let overlayOnEsc = false;
  const OVERLAY = '[role="dialog"], [role="alertdialog"], [role="menu"]';
  // Alt held: the start page shows the Alt+1..9 hints only then.
  let altHeld = $state(false);
  const noteAlt = (e: KeyboardEvent) => {
    altHeld = e.altKey && !e.ctrlKey && !e.metaKey;
    // Windows: a bare Alt release enters the window's menu mode, the next Alt only leaves it and never reaches the
    // page, so quick presses seemed to lag. preventDefault keeps Chromium/WebView2 from handing it to the system.
    if (e.key === "Alt") e.preventDefault();
  };
  const noteCtrl = (e: KeyboardEvent) => {
    noteAlt(e);
    // Capture am Fenster: vor xterm und CodeMirror, die Shell bekommt die Taste nicht.
    const dir = zoomKey(e, mac);
    if (dir !== null) {
      e.preventDefault();
      e.stopPropagation();
      setZoom(dir);
      return;
    }
    if (e.key === "Escape") overlayOnEsc = !!document.querySelector(OVERLAY);
    // F1 in jeder Ansicht, auch aus xterm (sendet sonst eine Escape-Folge) und CodeMirror.
    if (e.key === "F1") {
      e.preventDefault();
      e.stopPropagation();
      if (help) help = false;
      else if (!anyDialog && !document.querySelector(OVERLAY)) help = true;
      return;
    }
    // WebView2 wuerde neu laden: Sitzungen verwaisen. Im Terminal gehoert Strg+R/F5 der Shell (xterm verhindert selbst).
    const reload = e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r");
    if (reload && !(e.target instanceof Element && e.target.closest(".xterm"))) e.preventDefault();
    // Strg+1/2/3 (Claude/Editor/Git) and Strg+Umschalt+E (file manager) in every view, also in xterm (Strg+2/3
    // would send NUL/ESC there) and CodeMirror. Digits by code, so AZERTY works too. AltGr = Strg+Alt stays input.
    const ctrl = (e.ctrlKey || e.metaKey) && !e.altKey;
    const n = ctrl && !e.shiftKey ? ["Digit1", "Digit2", "Digit3"].indexOf(e.code) : -1;
    const files = ctrl && e.shiftKey && e.key.toLowerCase() === "e";
    if ((n < 0 && !files) || document.querySelector(OVERLAY)) return;
    e.preventDefault();
    e.stopPropagation();
    // On the start page: the selected project.
    const repo = nav.view === "list" ? list?.selectedRepo() : nav.viewRepo;
    if (files) return void (repo?.path && reveal(repo));
    const v = ROW_VIEWS[n][1];
    if (v !== nav.view && (nav.view === "list" || views.some((o) => o[1] === v))) VIEW_OPEN[v](repo);
  };

  // Alle Dialoge ausser der Hilfe (F1 schaltet sie um)
  const anyDialog = $derived(
    cloneOpen || createOpen || accountsOpen || shareOpen || joinOpen || claudeOpen || setup || rootOpen || profilesOpen || skillsOpen ||
      claudeAccountsOpen || settingsOpen || !!confirming.q || !!list?.dialogOpen() || ide.diffs.length > 0,
  );

  function onKey(e: KeyboardEvent) {
    // Strg+/ in jeder Ansicht; im Editor kommentiert CodeMirror damit aus (defaultPrevented), xterm behaelt sie.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === "/" && !e.defaultPrevented) {
      if (help) help = false;
      else if (!anyDialog && !document.querySelector(OVERLAY)) help = true;
      e.preventDefault();
      return;
    }
    // Im Terminal gehoeren fast alle Kuerzel der Shell (Readline: Strg+R/K/E/P/O/G ...).
    // Die Git-Ansicht hat ihre eigenen Kuerzel in GitView.svelte.
    // Der Editor hat Strg+S/Esc selbst (EditorView, CodeMirror); Esc verlaesst ihn nicht.
    if (nav.view !== "list") {
      if (((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "w") || (e.shiftKey && e.key === "Escape")) {
        e.preventDefault();
        back();
      } else if (e.key === "Escape" && nav.view === "git") {
        // Offene Dialoge/Menues schliessen sich selbst, Eingabefelder verlieren nur den Fokus.
        const el = document.activeElement;
        if (overlayOnEsc) return;
        e.preventDefault();
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.blur();
        else back();
      }
      return;
    }
    // Esc hat schon ein Dialog oder Menue geschlossen, nicht auch noch das Fenster.
    if (e.key === "Escape" && (overlayOnEsc || e.defaultPrevented)) return;
    // Offene Dialoge bekommen ihre Tasten selbst.
    if (help || anyDialog) return;
    list?.handleKey(e);
  }
</script>

<svelte:window onkeydown={onKey} onkeydowncapture={noteCtrl} onkeyup={noteAlt} onblur={() => (altHeld = false)} />

{#if amongUs.on}<IdleAmongUs rate={amongUs.rate} volume={amongUs.volume} />{/if}

<div
  data-ui="app.titlebar"
  data-theme-area="chrome"
  class="bg-chrome border-border flex h-9 items-center border-b {lights ? '' : 'pl-3.5'}"
  style:padding-left={lights ? `${8000 / zoom}px` : undefined}
  data-drag
>
  {#if nav.viewRepo}
    <!-- Global only: navigation, project context, view switcher. View actions live in each view's header. -->
    <!-- Switcher follows right after project and branch; the rest of the bar stays a drag region. -->
    <div class="flex min-w-0 items-center" data-drag>
    <Button
      variant="quiet"
      size="xs"
      class="{lights ? '' : '-ml-1.5'} mr-2 gap-1.5"
      onclick={back}
      aria-label={t("Projekte")}
      title={t("Zurück zu den Projekten ({mod}+Umschalt+W)", { mod })}><ArrowLeftIcon class="size-3.5" /> <span class={safeMode ? "max-lg:hidden" : "max-sm:hidden"}>{t("Projekte")}</span></Button
    >
    <!-- Bei wenig Platz kuerzt sich zuerst der Pfad, dann der Branch, zuletzt der Name (shrink-Gewichte; kleinere Abstaende lassen Bruchteile eines Pixels uebrig, das zeigt schon „…“). -->
    <div class="flex min-w-0 items-center gap-2 overflow-hidden" title={nav.viewRepo.path} data-drag>
      {#if nav.groupRepos.length > 1}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button {...props} variant="quiet" size="xs" class="min-w-0 shrink gap-1 font-semibold" title={t("Anderes Projekt der Gruppe")}>
                <span class="truncate">{split(nav.viewRepo!.rel)[1]}</span>
                <ChevronDownIcon class="size-3 shrink-0" />
              </Button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content align="start" sideOffset={4} class={cn(menuContent, "max-w-[calc(100vw-1rem)] min-w-48 rounded-lg shadow-lg")}>
              {#each nav.groupRepos as r (r.path)}
                <DropdownMenu.Item class={cn(menuItem, "py-1.5", r.path === nav.viewRepo.path && "font-semibold")} onSelect={() => r.path !== nav.viewRepo?.path && switchRepo(r)}>
                  <span class="min-w-0 flex-auto truncate">{split(r.rel)[1]}</span>
                  {#if r.branch}<span class="text-muted-foreground text-meta min-w-0 shrink-1000000 truncate font-mono">{r.branch}</span>{/if}
                </DropdownMenu.Item>
              {/each}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      {:else}
        <span class="text-ui truncate font-semibold" data-drag>
          {split(nav.viewRepo.rel)[1]}
        </span>
      {/if}
      {#if split(nav.viewRepo.rel)[0]}
        <span
          class="text-muted-foreground text-meta hidden shrink-1000000000000 truncate font-mono sm:block"
          data-drag
        >
          {split(nav.viewRepo.rel)[0]}
        </span>
      {/if}
      {#if nav.viewRepo.branch}
        <Badge variant="outline" class="text-muted-foreground text-meta min-w-0 shrink-1000000 gap-1 font-mono" data-drag>
          <GitBranchIcon class="size-3 shrink-0" />
          <span class="truncate" title={nav.viewRepo.branch} data-drag>{nav.viewRepo.branch}</span>
        </Badge>
      {/if}
    </div>
    </div>
    <span class="bg-border mx-3 h-4 w-px shrink-0"></span>
    <Segmented
      variant="nav"
      label={t("Ansicht")}
      value={nav.view as ViewKey}
      options={views}
      onchange={(v) => v !== nav.view && VIEW_OPEN[v](nav.viewRepo)}
    />
    <div class="min-w-2 flex-1 self-stretch" data-drag></div>
  {:else}
    <img
      src="/logo.png"
      alt=""
      class="mr-2 size-4 [image-rendering:pixelated]"
      data-drag
    />
    <span class="text-muted-foreground flex-1 text-ui font-semibold" data-drag>
      L'Atelier de Claude
    </span>
  {/if}
  {#if safeMode}
    <span class="text-warning text-meta mr-1 shrink-0 font-semibold max-lg:hidden">{t("Abgesicherter Modus")}</span>
    <Button
      variant="ghost"
      size="xs"
      class="mr-1 shrink-0 max-lg:text-warning"
      onclick={() => restarter.run(false)}
      aria-label={t("Normal neu starten")}
      title={`${t("Abgesicherter Modus")}: ${t("Mit Erweiterungen und eigenem Theme neu starten")}`}
      ><RotateCcwIcon class="size-3.5 lg:hidden" /><span class="max-lg:hidden">{t("Normal neu starten")}</span></Button
    >
  {/if}
  {#if updates.update}
    <Button
      variant="ghost"
      size="xs"
      class="text-primary mr-1 gap-1.5"
      disabled={updates.updating}
      onclick={() => installUpdate()}
      aria-label={updates.updating ? t("Aktualisiere…") : `Update ${updates.update.version}`}
      title={t("Update installieren und neu starten") + (updates.update.body ? `\n\n${updates.update.body}` : "")}
      ><DownloadIcon class="size-3.5" /> <span class="max-lg:hidden">{updates.updating ? t("Aktualisiere…") : `Update ${updates.update.version}`}</span></Button
    >
  {/if}
  {#if updates.missing.length}
    <Button
      variant="ghost"
      size="xs"
      class="mr-1 gap-1.5 text-warning"
      disabled={updates.installingDeps}
      onclick={installDeps}
      aria-label={updates.installingDeps ? t("Installiere…") : t("{list} installieren", { list: updates.missing.map((n) => DEPS[n]).join(" + ") })}
      title={t("Fehlt auf diesem Rechner: {list}. Klick installiert.", { list: updates.missing.map((n) => DEPS[n]).join(", ") })}
      ><DownloadIcon class="size-3.5" />
      <span class="max-lg:hidden">{updates.installingDeps ? t("Installiere…") : t("{list} installieren", { list: updates.missing.map((n) => DEPS[n]).join(" + ") })}</span></Button
    >
  {/if}
  {#if !mac}
    <!-- Fensterknoepfe wie bei Windows: nicht per Tab erreichbar, kein Fokusrahmen, Fokus bleibt im Terminal/der Suche. -->
    <IconButton
      size="window"
      tabindex={-1}
      onmousedown={(e) => e.preventDefault()}
      onclick={() => windowOp("minimize")}
      label={t("Minimieren")}
      title={undefined}><MinusIcon class="size-3.5" /></IconButton
    >
    <IconButton
      size="window"
      tabindex={-1}
      onmousedown={(e) => e.preventDefault()}
      onclick={() => windowOp("maximize")}
      label={maximized ? t("Wiederherstellen") : t("Maximieren")}
      title={undefined}
    >
      {#if maximized}
        <!-- Wiederherstellen: vorderes Quadrat unten links, hinteres oben rechts -->
        <svg class="size-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1">
          <rect x="0.5" y="2.5" width="9" height="9" rx="1" />
          <path d="M2.5 2.5V1.5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-1" />
        </svg>
      {:else}
        <SquareIcon class="size-3" />
      {/if}
    </IconButton>
    <IconButton
      size="window"
      tone="close"
      tabindex={-1}
      onmousedown={(e) => e.preventDefault()}
      onclick={() => closeWindow()}
      label={t("Schließen")}
      title={undefined}><XIcon class="size-3.5" /></IconButton
    >
  {/if}
</div>

<!-- The theme editor docks on the right (fixed, 340px): the app keeps working beside it as the live preview. -->
<div class="flex h-[calc(100vh-2.25rem)] flex-col" style:padding-right={themeEditor.open ? "340px" : undefined}>
  <Notice bind:text={notices.skillNotice} />
  <!-- Ueber allen Ansichten: Fehler aus Update, Wach-Halt oder Alt+E kommen auch aus Terminal und Git -->
  <Notice bind:text={notices.notice} />
  {#if !notices.notice}<Notice bind:text={notices.okNotice} kind="ok" />{/if}
  <Notice bind:text={ide.notice} kind="note" timeout={3000} />
  <!-- Meldungen von Erweiterungen in jeder Ansicht, wie ihre Dialoge -->
  <Notice bind:text={plugins.notice} kind={plugins.noticeKind} />
  <!-- Projekt empfiehlt Erweiterungen (.atelier/plugins.json): nur ein Hinweis, installiert wird einzeln in den Einstellungen -->
  <Notice bind:text={recText} kind="note" timeout={0}>
    <TextButton tone="inherit" underline onclick={() => ((exts.showTab = true), (settingsOpen = true))}>{t("Ansehen")}</TextButton>
    <TextButton tone="inherit" underline onclick={ignoreRecs}>{t("Ignorieren")}</TextButton>
  </Notice>
  <!-- Session tabs at the top in every view (also the start page), from the first session on. -->
  {#if sessions.list.length}
    <SessionTabs groups={tabView} active={sessions.active} onopen={openSessionTab} onend={endSession} onrename={renameSession} onreorder={(ids) => (sessions.order = ids)} />
  {/if}
  <ProjectList
    bind:this={list}
    {home}
    {mac}
    {mod}
    {altHeld}
    onclone={() => (cloneOpen = true)}
    oncreate={() => (createOpen = true)}
    onjoin={() => (joinOpen = true)}
    onpickroot={pickRoot}
    onsettings={() => (settingsOpen = true)}
    onhelp={() => (help = true)}
    onclose={() => closeWindow(true)}
  />

  <!-- Alle Terminals bleiben gemountet, sonst stirbt claude beim Zurueckgehen. -->
  <div class="flex min-h-0 flex-1 flex-col {nav.view === 'term' ? '' : 'hidden'}">
    {#if activeSession}
      {@const s = activeSession}
      {@const g = s.group ? projects.repoGroups.find((x) => x.name === s.group) : undefined}
      <ClaudeBar
        id={s.id}
        mode={sessions.modes[s.id]}
        footerEffort={sessions.efforts[s.id]}
        guest={!!s.guest}
        {side}
        ontoggleside={toggleSide}
        share={s.guest ? undefined : { on: !!shares[s.id], guests: shares[s.id]?.guests ?? 0, open: () => (shareOpen = true) }}
        onnew={s.guest ? undefined : s.group ? g && (() => launchGroup(g, true)) : () => launch(s.repo, true)}
        onskills={s.group || s.guest || isFree(s.repo) ? undefined : () => (skillsOpen = true)}
        onsettings={() => (claudeOpen = true)}
        onrestart={s.guest ? undefined : (m) => restartSession(s.id, m)}
      />
    {/if}
    <!-- ClaudeBar spans the full width so the activity panel starts below its bottom border. -->
    <div class="flex min-h-0 flex-1">
    <div class="flex min-w-0 flex-1 flex-col">
      <div class="min-h-0 flex-1">
      {#each sessions.list as s (s.id)}
        <Terminal
          id={s.id}
          cwd={s.repo.path}
          dirs={s.dirs}
          resume={s.resume}
          startMode={s.mode}
          guest={s.guest}
          onguest={(cwd) => (s.host = cwd)}
          visible={s.id === sessions.active}
          onexit={() => closeSession(s.id)}
          onmode={(m) => (sessions.modes[s.id] = m)}
          oneffort={(e) => (sessions.efforts[s.id] = e)}
          onfile={async (path, line, col) => {
            await openEdit(s.repo);
            if (nav.editRepo === s.repo) await openFile(s.repo.path, path, line, col && col - 1);
          }}
        />
      {/each}
      </div>
    </div>
    {#if side && activeSession && nav.view === "term"}
      <Splitter bind:size={sideW} invert min={260} max={720} key="term.side" />
      <div class="min-h-0 shrink-0 py-2 pr-2" style="width:{sideW}px; max-width:max(260px, 40%)">
        <!-- Verlauf: every tab in this folder counts as open, also those of a repo group starting here. -->
        <ActivityPanel
          cwd={activeSession.host ?? activeSession.repo.path}
          id={activeSession.id}
          guest={!!activeSession.guest}
          history={activeSession.guest
            ? undefined
            : {
                open: sessions.tabGroups
                  .flatMap((g) => g.list)
                  .filter((s) => !s.guest && s.repo.path === activeSession.repo.path)
                  .map((s) => ({ id: s.id, sid: sessions.panels[s.id]?.sid, state: sessions.tabs[s.id] })),
                onopen: openSessionTab,
                onresume: resumeSession,
              }}
        />
      </div>
    {/if}
  </div>
  </div>

  {#if nav.editRepo}
    <div class="min-h-0 flex-1">
      {#key nav.editRepo.path}
        <EditorView repo={nav.editRepo.path} />
      {/key}
    </div>
  {/if}

  {#if nav.gitRepo}
    <div class="min-h-0 flex-1">
      {#key nav.gitRepo.path}
        <GitView
          repo={nav.gitRepo.path}
          unity={isUnity(nav.gitRepo)}
          onedit={async (path, line) => {
            const repo = nav.gitRepo!;
            // openEdit waits for the git view to let go; before that editRepo is still unset.
            await openEdit(repo);
            if (nav.editRepo?.path === repo.path) await openFile(repo.path, path, line);
          }}
          {accounts}
          onaccounts={() => (accountsOpen = true)}
          onbranch={(b) => nav.gitRepo && (nav.gitRepo.branch = b)}
        />
      {/key}
    </div>
  {/if}

</div>

<RootDialog open={setup || rootOpen} first={setup} root={projects.root} onchoose={chooseRoot} onclose={() => (rootOpen = false)} />

<ThemeEditor />

<SettingsDialog
  bind:open={settingsOpen}
  bind:amongUs
  {mac}
  {version}
  update={updates.update}
  checking={updates.checking}
  updating={updates.updating}
  {autostart}
  {tray}
  {lidAwake}
  {zoom}
  onautostart={toggleAutostart}
  ontray={toggleTray}
  onlidawake={toggleLidAwake}
  onzoom={setZoom}
  onamongus={saveAmongUs}
  oncheckupdate={() => checkUpdate(true)}
  oninstall={installUpdate}
  onclaude={() => openSub("claude", "settings")}
  onclaudeaccounts={() => openSub("claudeAccounts", "settings")}
  onprofiles={() => openSub("profiles", "settings")}
  ongitaccounts={() => openSub("accounts", "settings")}
  onhelp={() => openSub("help", "settings")}
/>
<HelpDialog bind:open={help} {mac} {mod} />
<ClaudeSettingsDialog bind:open={claudeOpen} />
<ClaudeAccountsDialog bind:open={claudeAccountsOpen} running={sessions.list.length} />
{#if activeSession && !activeSession.guest}<ShareDialog bind:open={shareOpen} id={activeSession.id} cwd={activeSession.repo.path} />{/if}
<JoinDialog bind:open={joinOpen} onjoin={join} />

{#if activeSession && !activeSession.group && !activeSession.guest && !isFree(activeSession.repo)}
  {@const r = activeSession.repo}
  <SkillsDialog
    bind:open={skillsOpen}
    repo={r.path}
    name={split(r.rel)[1]}
    kind={r.kind}
    store={skillState.store}
    onproject={(ps) => setProjectSkills(r.path, ps)}
  />
{/if}
<ProfilesDialog bind:open={profilesOpen} store={skillState.store} repos={projects.repos} repo={list?.selectedRepo()?.path} onsave={saveProfiles} />

{#if store}
  <AccountsDialog bind:open={accountsOpen} {store} bind:accounts />
{/if}
<CloneDialog
  bind:open={cloneOpen}
  {accounts}
  root={projects.root || home}
  existing={projects.repos.map((r) => r.path)}
  onclone={(path: string) => list!.cloned(path)}
  onaccounts={() => openSub("accounts", "clone")}
/>
<CreateDialog
  bind:open={createOpen}
  {accounts}
  root={projects.root || home}
  oncreate={(path: string) => list!.cloned(path)}
  onaccounts={() => openSub("accounts", "create")}
/>

<IdeDiff />

<!-- ctx.ui.prompt/pick der Erweiterungen, auch wenn gerade nicht der Editor sichtbar ist. -->
<PluginDialogs />

<!-- Ein Dialog fuer alle Rueckfragen aus confirm() (window.confirm geht in der Webview nicht). Nur ausserhalb von
     Dialogen nutzen; in Dialogen fragt die Zeile selbst nach (Inline-Bestaetigung). -->
<ConfirmDialog
  open={!!confirming.q}
  title={confirming.q?.title ?? ""}
  action={confirming.q?.action ?? ""}
  tone={confirming.q?.tone}
  wide={!!confirming.q?.items}
  onconfirm={() => answer(true)}
  oncancel={() => answer(false)}
>
  {#if confirming.q?.message}
    <p class="text-muted-foreground text-body break-words whitespace-pre-line">{confirming.q.message}</p>
  {/if}
  {#if confirming.q?.items}
    <ul class="border-border/60 divide-border/60 divide-y rounded-lg border">
      {#each confirming.q.items as it}
        <li class="flex items-start gap-2.5 px-3 py-2">
          <PackageIcon class="text-primary mt-0.5 size-4 shrink-0" />
          <div class="min-w-0">
            <div class="text-body font-medium">{it.name}</div>
            <div class="text-muted-foreground text-ui break-words">{it.detail}</div>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</ConfirmDialog>

