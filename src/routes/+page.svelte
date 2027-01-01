<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import { getVersion } from "@tauri-apps/api/app";
  import { homeDir } from "@tauri-apps/api/path";
  import { settings, type Store } from "$lib/settings";
  import { enable, disable, isEnabled } from "@tauri-apps/plugin-autostart";
  import { relaunch } from "@tauri-apps/plugin-process";

  import { TextButton } from "$lib/atelier-ui";
  import { confirm } from "$lib/confirm.svelte";
  import type { RepoGroup } from "$lib/components/GroupDialog.svelte";
  import ProjectList, { ROW_VIEWS, isUnity, reveal } from "$lib/components/start/ProjectList.svelte";
  import SettingsDialog from "$lib/components/SettingsDialog.svelte";
  import ThemeEditor from "$lib/components/theme/ThemeEditor.svelte";
  import { themeEditor, toggleThemeCss, userCss } from "$lib/themes.svelte";
  import { SHIFT } from "$lib/editor.logic";
  import { exts, ignoreRecs, initExtensions, loadRecs, pendingRecs } from "$lib/extensions.svelte";
  import { initPlugins, pluginKeys, plugins } from "$lib/plugins/host.svelte";
  import Notice from "$lib/components/Notice.svelte";
  import { clampZoom, zoomKey, zoomStep } from "$lib/zoom";
  import { installLinkLock, installZoomGestures, windowOp } from "$lib/shell";
  import { checkUpdate, installUpdateCheck, loadMissing, updates } from "$lib/updates.svelte";
  import IdleAmongUs from "$lib/components/IdleAmongUs.svelte";
  import TerminalArea from "$lib/components/shell/TerminalArea.svelte";
  import SessionTabs, { type TabGroupView } from "$lib/components/SessionTabs.svelte";
  import GitView from "$lib/components/git/GitView.svelte";
  import EditorView from "$lib/components/editor/EditorView.svelte";
  import { isDirty, open as openFile, saveAll } from "$lib/editor.svelte";
  import AppDialogs, { dialogOpen, dialogs, gitAccounts, openSub } from "$lib/components/shell/AppDialogs.svelte";
  import TitleBar from "$lib/components/shell/TitleBar.svelte";
  import { claudeTarget, ide, listenIde } from "$lib/ide.svelte";
  import { listenAgent } from "$lib/agent.svelte";
  import { restarter, safeMode } from "$lib/safemode";
  import { initDev } from "$lib/plugins/dev.svelte";
  import { listen } from "@tauri-apps/api/event";
  import { editorDirty } from "$lib/files";
  import type { Account } from "$lib/git";
  import { VIEW_OPEN, back, endSession, hasView, nav, openEdit, openSessionTab } from "$lib/nav.svelte";
  import { notices } from "$lib/notices.svelte";
  import { projects, rescan, type Cache } from "$lib/projects.svelte";
  import { loadSkills } from "$lib/projectskills.svelte";
  import { baseName, installPoll, pollTitles, renameSession, sessionOf, sessions } from "$lib/sessions.svelte";
  import { loadLayouts } from "$lib/layouts.svelte";
  import { keyCmd, keys, loadKeys, overlayOpen, setPluginKeys } from "$lib/keys.svelte";
  import type { Context } from "$lib/keys.logic";
  import { LANG, t } from "$lib/i18n";

  // raw: die Store-Instanz nicht proxien; null bis onMount geladen hat.
  let store = $state.raw<Store>(null!);
  let home = $state("");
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
  // Editor-Puffer oder ungespeicherte keybindings.json.
  const unsaved = () => isDirty() || keys.draft !== null;
  // Ein Entwurf der keybindings.json laesst sich nur in den Einstellungen speichern: dann kein Knopf, der "alles" verspricht.
  const saveFirst = (label: string) => (isDirty() && keys.draft === null ? { save: { label, run: () => saveAll() } } : {});
  // Rust fragt vor dem Beenden nach, solange irgendwo ungespeicherte Aenderungen liegen.
  $effect(() => {
    editorDirty(unsaved()).catch(() => {});
  });
  onMount(() => void loadKeys());
  onMount(() => void loadLayouts());
  $effect(() => setPluginKeys(pluginKeys()));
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

  // macOS: native Ampeln im Overlay-Titelbalken (tauri.macos.conf.json) statt eigener Knoepfe.
  const mac = navigator.userAgent.includes("Mac");
  const mod = mac ? "⌘" : t("Strg");
  // Rust messages (errors, tray) in the UI language.
  onMount(() => void invoke("set_lang", { lang: LANG }).catch(() => {}));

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
    const lost = [sessions.list.length ? sessionsLost() : "", unsaved() ? t("Ungespeicherte Änderungen gehen dabei verloren.") : ""].filter(Boolean);
    const message = [t("Esc schließt das Fenster und beendet die App."), ...lost].join(" ");
    if (await confirm(message, t("Beenden"), t("L'Atelier de Claude beenden?"), saveFirst(t("Speichern und beenden")))) await invoke("quit_now");
  }

  /** Ein Neustart laeuft an der Rueckfrage in Rust vorbei: hier fragen. */
  async function mayRestart(title: string, ask = confirm) {
    if (unsaved() && !(await ask(t("Ungespeicherte Änderungen gehen dabei verloren."), t("Neu starten"), title, saveFirst(t("Speichern und neu starten"))))) return false;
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
    gitAccounts.list = (await store.get<Account[]>("accounts")) ?? [];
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
      dialogs.setup = true;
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

  onMount(() => installPoll(nav, openSessionTab));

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
      if (await confirm(e.payload, t("Beenden"), t("L'Atelier de Claude beenden?"), saveFirst(t("Speichern und beenden")))) await invoke("quit_now");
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
    // Der Ausweg aus kaputtem Theme-CSS: fest, in jeder Ansicht, auch ueber Dialogen.
    if (e.key === "F12" && (mac ? e.metaKey : e.ctrlKey) && e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat)
        notices.okNotice = !toggleThemeCss()
          ? t("Abgesicherter Modus: eigenes Theme-CSS ist aus.")
          : userCss.off
            ? t("Eigenes Theme-CSS ist aus. {key} schaltet es wieder ein.", { key: `${mod} + ${SHIFT} + F12` })
            : t("Eigenes Theme-CSS ist an.");
      return;
    }
    const dir = zoomKey(e, mac);
    if (dir !== null) {
      e.preventDefault();
      e.stopPropagation();
      setZoom(dir);
      return;
    }
    if (e.key === "Escape") overlayOnEsc = overlayOpen();
    // F1 in jeder Ansicht, auch aus xterm (sendet sonst eine Escape-Folge) und CodeMirror.
    if (e.key === "F1") {
      e.preventDefault();
      e.stopPropagation();
      if (dialogs.help) dialogs.help = false;
      else if (!anyDialog && !overlayOpen()) dialogs.help = true;
      return;
    }
    // WebView2 wuerde neu laden: Sitzungen verwaisen. Im Terminal gehoert Strg+R/F5 der Shell (xterm verhindert selbst).
    const reload = e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r");
    if (reload && !(e.target instanceof Element && e.target.closest(".xterm"))) e.preventDefault();
    // Strg+1/2/3 (Claude/Editor/Git) and Strg+Umschalt+E (file manager) in every view, also in xterm (Strg+2/3
    // would send NUL/ESC there) and CodeMirror. Digits by code, so AZERTY works too. AltGr = Strg+Alt stays input.
    const cmd = pageCmd(e, "global");
    const n = ["view.claude", "view.editor", "view.git"].indexOf(cmd ?? "");
    const files = cmd === "project.reveal";
    const fresh = cmd === "session.new";
    if ((n < 0 && !files && !fresh) || overlayOpen()) return;
    e.preventDefault();
    e.stopPropagation();
    // Gaeste haben keine eigenen Sitzungen zu starten (kein Knopf); die Taste geht trotzdem nicht an den Host.
    if (fresh) return void (sessions.activeSession?.guest || (dialogs.newSession = true));
    // On the start page: the selected project.
    const repo = nav.view === "list" ? list?.selectedRepo() : nav.viewRepo;
    if (files) return void (repo?.path && reveal(repo));
    const v = ROW_VIEWS[n][1];
    if (v !== nav.view && (nav.view === "list" || hasView(v))) VIEW_OPEN[v](repo);
  };

  // Die lokalen Kontexte zaehlen mit: eine User-Regel dort steht vorn und nimmt dem App-Standard die Taste.
  const localContexts = (e: KeyboardEvent): Context[] => {
    if (nav.view === "list") return ["list"];
    if (nav.view === "git") return document.querySelector('[data-ui="git.merge"]') ? ["git", "merge"] : ["git"];
    if (nav.view !== "edit") return [];
    return e.target instanceof Element && e.target.closest(".cm-editor") ? ["editor", "code"] : ["editor"];
  };
  const pageCmd = (e: KeyboardEvent, own: Context) => keyCmd(e, [own, ...localContexts(e)]);

  // Alle Dialoge ausser der Hilfe (F1 schaltet sie um)
  const anyDialog = $derived(dialogOpen() || !!list?.dialogOpen());

  function onKey(e: KeyboardEvent) {
    // Strg+/ in jeder Ansicht; im Editor kommentiert CodeMirror damit aus (defaultPrevented), xterm behaelt sie.
    const cmd = pageCmd(e, "app");
    if (cmd === "help.toggle" && !e.defaultPrevented) {
      if (dialogs.help) dialogs.help = false;
      else if (!anyDialog && !overlayOpen()) dialogs.help = true;
      e.preventDefault();
      return;
    }
    // Im Terminal gehoeren fast alle Kuerzel der Shell (Readline: Strg+R/K/E/P/O/G ...).
    // Die Git-Ansicht hat ihre eigenen Kuerzel in GitView.svelte.
    // Der Editor hat Strg+S/Esc selbst (EditorView, CodeMirror); Esc verlaesst ihn nicht.
    if (nav.view !== "list") {
      if (cmd === "view.back") {
        e.preventDefault();
        // Bei Umschalt+Esc hat der Dialog sich hier schon geschlossen, darum der Stand vor dem Tastendruck.
        if (!overlayOpen() && !(e.key === "Escape" && overlayOnEsc)) back();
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
    if (dialogs.help || anyDialog) return;
    list?.handleKey(e);
  }
</script>

<svelte:window onkeydown={onKey} onkeydowncapture={noteCtrl} onkeyup={noteAlt} onfocus={loadKeys} onblur={() => (altHeld = false)} />

<!-- Endlos laufende Figur: bei reduzierter Bewegung gar nicht. -->
{#if amongUs.on && !matchMedia("(prefers-reduced-motion: reduce)").matches}<IdleAmongUs rate={amongUs.rate} volume={amongUs.volume} />{/if}

<TitleBar {mac} {zoom} onclose={() => closeWindow()} onupdate={() => installUpdate()} />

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
    <TextButton tone="inherit" underline onclick={() => ((exts.showTab = true), (dialogs.settings = true))}>{t("Ansehen")}</TextButton>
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
    {altHeld}
    onclone={() => (dialogs.clone = true)}
    oncreate={() => (dialogs.create = true)}
    onjoin={() => (dialogs.join = true)}
    onpickroot={() => (dialogs.root = true)}
    onsettings={() => (dialogs.settings = true)}
    onhelp={() => (dialogs.help = true)}
    onclose={() => closeWindow(true)}
  />

  <TerminalArea onshare={() => (dialogs.share = true)} onskills={() => (dialogs.skills = true)} onsettings={() => (dialogs.claude = true)} />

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
          accounts={gitAccounts.list}
          onaccounts={() => (dialogs.accounts = true)}
          onbranch={(b) => nav.gitRepo && (nav.gitRepo.branch = b)}
        />
      {/key}
    </div>
  {/if}

</div>

<ThemeEditor />

<SettingsDialog
  bind:open={dialogs.settings}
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
<AppDialogs
  {store}
  {home}
  {mac}
  {mod}
  selected={list?.selectedRepo()?.path}
  oncloned={(path) => list!.cloned(path)}
/>
