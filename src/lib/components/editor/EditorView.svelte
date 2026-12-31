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
  import { FILES, PROBLEMS, SEARCH, activate, groupOf, panelPath, type PanelId } from "$lib/dock";
  import { closeTab, editor, focus, permanent, resetLayout, save, setLayout, togglePanel, watch } from "$lib/editor.svelte";
  import { MOD, SHIFT } from "$lib/editor.logic";
  import Dock, { type TabInfo } from "./Dock.svelte";
  import FileTree from "./FileTree.svelte";
  import CodePane from "./CodePane.svelte";
  import QuickOpen from "./QuickOpen.svelte";
  import TabSwitcher from "./TabSwitcher.svelte";
  import ProblemsPane from "./ProblemsPane.svelte";
  import SearchPane from "./SearchPane.svelte";
  import PluginPane from "./PluginPane.svelte";
  import { current, keyCommand, panelInfo, runCommand } from "$lib/plugins/host.svelte";
  import { lsp } from "$lib/lsp.svelte";
  import { problems } from "$lib/lsp.logic";
  import { mergeDiags } from "$lib/plugins/edits";
  import { pluginDiags } from "$lib/plugins/diag.svelte";
  import { notifyActive } from "$lib/plugins/editorapi";
  import ViewerPane from "./ViewerPane.svelte";
  import { t } from "$lib/i18n";

  let { repo }: { repo: string } = $props();

  const s = $derived(editor(repo));
  const dirty = $derived(Object.values(s.files).filter((f) => f.dirty).length);
  const found = $derived(problems(mergeDiags(lsp.diags, pluginDiags), repo));
  // Badge color follows the worst finding (1 = error, 2 = warning).
  const worst = $derived(Math.min(...found.map((p) => p.d.severity ?? 1)));
  let quick = $state(false);
  let quickInit = $state("");

  // Aenderungen von aussen (claude im Terminal) nur verfolgen, solange die Ansicht sichtbar ist.
  $effect(() => watch(repo));

  // onDidChangeActive der Erweiterungen: aktive Datei (oder keine, z. B. Viewer-Tab) hat gewechselt; beim Abbau: kein Editor mehr.
  $effect(() => {
    const a = s.active;
    void (a !== null && s.files[a]);
    untrack(() => notifyActive(repo));
  });
  $effect(() => () => notifyActive(null));

  // Zielprojekt fuer reveal und Einstellungen der Erweiterungen.
  $effect(() => {
    current.repo = repo;
    return () => {
      if (current.repo === repo) current.repo = null;
    };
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

  function onKey(e: KeyboardEvent) {
    // Go to line like VS Code: Ctrl+G everywhere, also on the Mac (Cmd+G stays find next there). CodeMirror swallows it (gotoline.ts).
    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "g") {
      e.preventDefault();
      [quickInit, quick] = [":", true];
      return;
    }
    // CodeMirror speichert die eigene Datei selbst (Mod-s) und setzt dann defaultPrevented; Mod-Shift-m ebenso.
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (e.shiftKey) {
      const k = e.key.toLowerCase();
      if (k === "f") void findInFiles();
      else if (k === "o") [quickInit, quick] = ["@", true];
      else if (k === "p") [quickInit, quick] = [">", true];
      else if (k !== "m") return;
      else if (!e.defaultPrevented) togglePanel(repo, "problems");
      e.preventDefault();
      return;
    }
    const key = e.key.toLowerCase();
    if (key === "s") {
      if (!e.defaultPrevented) save(repo);
    } else if (key === "p") [quickInit, quick] = ["", true];
    // Nicht, wenn CodeMirror die Taste schon nutzt (Ctrl-T vertauscht auf dem Mac Zeichen).
    else if (key === "t" && !e.defaultPrevented) [quickInit, quick] = ["#", true];
    else return;
    // Auch Strg+P: sonst oeffnet die WebView den Druckdialog.
    e.preventDefault();
  }
</script>

<!-- Die Kuerzel der Erweiterungen (contributes.keybindings) kommen nach dem Kern: was onKey oder CodeMirror belegt hat, bleibt unangetastet. -->
<svelte:window
  onkeydown={(e) => {
    onKey(e);
    // Nicht bei AltGr (tippt Zeichen) und nicht, solange ein Dialog den Fokus hat.
    const skip = e.defaultPrevented || e.getModifierState("AltGraph") || document.activeElement?.closest("[role=dialog]");
    const cmd = skip ? null : keyCommand(e);
    if (!cmd) return;
    e.preventDefault();
    void runCommand(cmd.pluginId, cmd.id);
  }}
/>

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
  <Empty icon={FileCodeIcon} hint="{MOD}+P">{t("Datei im Baum wählen oder schnell öffnen.")}</Empty>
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

<div class="flex h-full min-h-0 flex-col text-ui">
  <div class="bg-chrome border-border @container flex items-center gap-0.5 border-b px-2 py-1">
    <Button
      variant="quiet"
      size="xs"
      disabled={!s.active || !s.files[s.active]?.dirty}
      title={t("Speichern ({key})", { key: `${MOD}+S` })}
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
      {@render toggle("search", t("Suche"), SearchIcon, t("Suche ({key})", { key: `${MOD}+${SHIFT}+F` }))}
      {@render toggle("problems", t("Probleme"), CircleAlertIcon, t("Probleme ({key})", { key: `${MOD}+${SHIFT}+M` }))}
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
            title={t("Dateien links, Editor in der Mitte; offene Dateien bleiben")}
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

