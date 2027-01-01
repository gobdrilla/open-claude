<script lang="ts">
  // Editor-Ansicht eines Projekts: verdrahtet Dock, Dateibaum und Code-Panels mit dem Store.
  // Haelt selbst keinen Zustand: beim Wechsel zu Terminal/Git wird sie abgebaut, Puffer und Layout liegen in $lib/editor.svelte.
  import Notice from "$lib/components/Notice.svelte";
  import { DropdownMenu } from "bits-ui";
  import { Button, Empty, IconButton, fileIcon, menuContent, menuItem } from "$lib/atelier-ui";
  import SaveIcon from "@lucide/svelte/icons/save";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import PanelLeftIcon from "@lucide/svelte/icons/panel-left";
  import LayoutDashboardIcon from "@lucide/svelte/icons/layout-dashboard";
  import FileCodeIcon from "@lucide/svelte/icons/file-code";
  import FolderTreeIcon from "@lucide/svelte/icons/folder-tree";
  import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
  import SearchIcon from "@lucide/svelte/icons/search";
  import BlocksIcon from "@lucide/svelte/icons/blocks";
  import { tick, untrack } from "svelte";
  import { FILES, PROBLEMS, SEARCH, activate, filePanel, groupOf, panelPath, type PanelId } from "$lib/dock";
  import { focusCode, closeTab, editor, focus, permanent, resetLayout, save, setLayout, togglePanel, watch } from "$lib/editor.svelte";
  import Dock, { type TabInfo } from "./Dock.svelte";
  import FileTree from "./FileTree.svelte";
  import CodePane from "./CodePane.svelte";
  import QuickOpen from "./QuickOpen.svelte";
  import TabSwitcher from "./TabSwitcher.svelte";
  import ProblemsPane from "./ProblemsPane.svelte";
  import SearchPane from "./SearchPane.svelte";
  import PluginPane from "./PluginPane.svelte";
  import { current, needRepo, panelInfo, runCommand } from "$lib/plugins/host.svelte";
  import { splitPanelKey } from "$lib/plugins/manifest";
  import { problems } from "$lib/plugins/edits";
  import { pluginDiags } from "$lib/plugins/diag.svelte";
  import { notifyActive } from "$lib/plugins/editorapi";
  import ViewerPane from "./ViewerPane.svelte";
  import { keyCmd, keyText, withKey, overlayOpen } from "$lib/keys.svelte";
  import { t } from "$lib/i18n";

  let { repo }: { repo: string } = $props();

  const s = $derived(editor(repo));
  const dirty = $derived(Object.values(s.files).filter((f) => f.dirty).length);
  const found = $derived(problems(pluginDiags, repo));
  // Badge color follows the worst finding (1 = error, 2 = warning).
  const worst = $derived(Math.min(...found.map((p) => p.d.severity ?? 1)));
  let quick = $state(false);
  let quickInit = $state("");

  // Aenderungen von aussen (claude im Terminal) nur verfolgen, solange die Ansicht sichtbar ist.
  $effect(() => watch(repo));

  // Reihenfolge: beim Abbau erst "kein Editor" melden (Projekt noch gesetzt), beim Aufbau erst das Projekt setzen.
  $effect(() => () => notifyActive(null));

  // Zielprojekt fuer reveal und Einstellungen der Erweiterungen; vor onDidChangeActive, dessen Listener es schon brauchen.
  $effect(() => {
    current.repo = repo;
    // Auch ein Projekt ohne offene Datei braucht seine Werte.
    untrack(() => void needRepo(repo));
    return () => {
      if (current.repo === repo) current.repo = null;
    };
  });

  // onDidChangeActive der Erweiterungen: aktive Datei (oder keine, z. B. Viewer-Tab) hat gewechselt.
  $effect(() => {
    const a = s.active;
    void (a !== null && s.files[a]);
    untrack(() => notifyActive(repo));
  });

  function info(id: PanelId): TabInfo {
    // Panels close via their toolbar toggle; only file tabs carry an x.
    if (id === FILES) return { title: t("Dateien"), icon: FolderTreeIcon, closable: false };
    if (id === PROBLEMS) return { title: t("Probleme"), icon: CircleAlertIcon, closable: false };
    if (id === SEARCH) return { title: t("Suche"), icon: SearchIcon, closable: false };
    const pl = panelInfo(id);
    if (pl) return { title: pl.title, hint: `${pl.title} (${pl.plugin})`, icon: BlocksIcon };
    const path = panelPath(id) ?? "";
    const f = s.files[path];
    // Auf der Platte geloescht, Puffer hat noch Aenderungen: der Tab bleibt und sagt es.
    const gone = f?.conflict === "deleted" ? t(" (gelöscht)") : "";
    const { icon, tint } = fileIcon(path);
    const preview = s.preview === path;
    const hint = path + gone + (preview ? t(" – Vorschau, Doppelklick behält den Tab") : "");
    return { title: path.slice(path.lastIndexOf("/") + 1) + gone, hint, dirty: f?.dirty, icon, tint, preview };
  }

  // Wie VS Code: Suche zeigen und ins Feld springen, nie ausblenden.
  async function findInFiles() {
    if (groupOf(s.layout, SEARCH)) setLayout(repo, activate(s.layout, SEARCH));
    else togglePanel(repo, "search");
    await tick();
    document.querySelector<HTMLInputElement>("[data-search]")?.select();
  }

  /** Aktive Datei schliessen und im naechsten Tab weitertippen koennen; wer im Baum steht, bleibt dort. */
  async function closeActive() {
    if (s.active === null || !(await closeTab(repo, filePanel(s.active)))) return;
    await tick();
    if (s.active !== null && document.activeElement === document.body) await focusCode(s.active);
  }

  function onKey(e: KeyboardEvent) {
    const cmd = keyCmd(e, "editor");
    // Kuerzel der Erweiterungen (und User-Regeln dafuer): nie, was CodeMirror schon genutzt hat, nie unter Dialog oder Menue.
    const plugin = splitPanelKey(cmd ?? "");
    if (plugin) {
      if (e.defaultPrevented || overlayOpen()) return;
      e.preventDefault();
      return void runCommand(...plugin);
    }
    // Schnellsuche offen: Strg+P, Strg+Umschalt+P ... wechseln dort die Art der Suche.
    if (cmd && !quick && overlayOpen()) return e.preventDefault();
    // Go to line like VS Code: Ctrl+G everywhere, also on the Mac (Cmd+G stays find next there). CodeMirror swallows it (gotoline.ts).
    if (cmd === "editor.gotoLine") [quickInit, quick] = [":", true];
    else if (cmd === "editor.search") void findInFiles();
    else if (cmd === "editor.fileSymbols") [quickInit, quick] = ["@", true];
    else if (cmd === "editor.commands") [quickInit, quick] = [">", true];
    // CodeMirror speichert die eigene Datei selbst (Mod-s) und setzt dann defaultPrevented; Mod-Shift-m ebenso.
    else if (cmd === "editor.problems") {
      if (!e.defaultPrevented) togglePanel(repo, "problems");
    } else if (cmd === "editor.save") {
      if (!e.defaultPrevented) save(repo);
    } else if (cmd === "editor.closeTab") {
      // Gehalten: nicht einen Tab nach dem anderen.
      if (!e.repeat) void closeActive();
    } else if (cmd === "editor.quickOpen") [quickInit, quick] = ["", true];
    // Nicht, wenn CodeMirror die Taste schon nutzt (Ctrl-T vertauscht auf dem Mac Zeichen).
    else if (cmd === "editor.projectSymbols" && !e.defaultPrevented) [quickInit, quick] = ["#", true];
    else return;
    // Auch Strg+P: sonst oeffnet die WebView den Druckdialog.
    e.preventDefault();
  }
</script>

<svelte:window onkeydown={onKey} />

<QuickOpen {repo} bind:open={quick} initial={quickInit} />
<TabSwitcher {repo} />

{#snippet panel(id: PanelId)}
  {#if id === FILES}
    <FileTree {repo} />
  {:else if id === PROBLEMS}
    <ProblemsPane {repo} />
  {:else if id === SEARCH}
    <SearchPane {repo} />
  {:else if panelInfo(id)}
    <PluginPane {repo} {id} />
  {:else if s.viewing[panelPath(id) ?? ""] !== undefined}
    <ViewerPane {repo} path={panelPath(id) ?? ""} />
  {:else if s.blocked[panelPath(id) ?? ""]}
    <Empty icon={FileCodeIcon}>{s.blocked[panelPath(id) ?? ""]}</Empty>
  {:else}
    <CodePane {repo} path={panelPath(id) ?? ""} />
  {/if}
{/snippet}

{#snippet empty()}
  <Empty icon={FileCodeIcon} hint={keyText("editor.quickOpen")}>{t("Datei im Baum wählen oder schnell öffnen.")}</Empty>
{/snippet}

{#snippet toggle(id: "files" | "search" | "problems", label: string, Icon: typeof SaveIcon, title = label)}
  <!-- Pressed only while visible: a tab behind another one in its group is not -->
  {@const on = groupOf(s.layout, id)?.active === id}
  <!-- Narrow window: icon only, the tooltip keeps the name. -->
  <Button
    variant="toggle"
    size="xs"
    aria-pressed={on}
    title={on ? t("{name} ausblenden", { name: title }) : t("{name} einblenden", { name: title })}
    onclick={() => (id === "search" && !on ? findInFiles() : togglePanel(repo, id))}
    ><Icon /> <span class="@max-[72rem]:hidden">{label}</span>
    <!-- Also at 0: a badge that appears later widened the button and moved every toggle left of it. -->
    {#if id === "problems"}
      <span
        class="text-meta rounded-full px-1.5 tabular-nums {worst === 1
          ? 'bg-destructive/15 text-destructive'
          : worst === 2
            ? 'bg-warning/15 text-warning'
            : 'bg-muted text-muted-foreground'}">{found.length}</span
      >
    {/if}</Button
  >
{/snippet}

<div data-ui="editor" class="flex h-full min-h-0 flex-col text-ui">
  <div data-ui="editor.toolbar" class="bg-chrome border-border @container flex items-center gap-0.5 border-b px-2 py-1">
    <Button
      variant="quiet"
      size="xs"
      disabled={!s.active || !s.files[s.active]?.dirty}
      title={withKey(t("Speichern"), "editor.save")}
      onclick={() => save(repo)}><SaveIcon /> {t("Speichern")}</Button
    >
    {#if dirty}
      <span class="text-muted-foreground ml-1 flex items-center gap-1.5 text-meta" role="status">
        <span class="bg-primary size-1.5 rounded-full"></span>
        {t("{n} ungespeichert", { n: dirty })}
      </span>
    {/if}
    <span class="flex-1"></span>
    <span class="bg-muted/60 flex items-center gap-0.5 rounded-md p-0.5">
      {@render toggle("files", t("Dateien"), PanelLeftIcon)}
      {@render toggle("search", t("Suche"), SearchIcon, withKey(t("Suche"), "editor.search"))}
      {@render toggle("problems", t("Probleme"), CircleAlertIcon, withKey(t("Probleme"), "editor.problems"))}
    </span>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <IconButton {...props} size="md" label={t("Weitere Optionen")}><EllipsisIcon class="size-3.5" /></IconButton>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" class={menuContent}>
          <DropdownMenu.Item
            class={menuItem}
            title={t("Panels wie im Layout anordnen; offene Dateien bleiben")}
            onSelect={() => resetLayout(repo)}><LayoutDashboardIcon class="size-3.5" /> {t("Layout zurücksetzen")}</DropdownMenu.Item
          >
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  </div>
  <Notice bind:text={() => s.error, (v) => (s.error = v)} />
  <div class="min-h-0 flex-1 p-1">
    <Dock
      layout={s.layout}
      onlayout={(l) => setLayout(repo, l)}
      onclose={(p) => closeTab(repo, p)}
      onfocus={(p) => focus(repo, p)}
      ontabdblclick={(p) => permanent(repo, panelPath(p) ?? "")}
      tab={info}
      {panel}
      {empty}
    />
  </div>
</div>

