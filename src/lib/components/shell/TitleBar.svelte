<script lang="ts">
  // Titelleiste: Zurueck, Projekt und Branch, Ansichtswechsel, abgesicherter Modus, Update, Voraussetzungen und
  // Fensterknoepfe. Was eine Rueckfrage der Seite braucht (Schliessen, Update), kommt als Callback.
  import { onMount } from "svelte";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { DropdownMenu } from "bits-ui";
  import { Badge, Button, IconButton, Segmented, menuContent, menuItem } from "$lib/atelier-ui";
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import DownloadIcon from "@lucide/svelte/icons/download";
  import FileCodeIcon from "@lucide/svelte/icons/file-code";
  import GitBranchIcon from "@lucide/svelte/icons/git-branch";
  import LayoutDashboardIcon from "@lucide/svelte/icons/layout-dashboard";
  import MinusIcon from "@lucide/svelte/icons/minus";
  import RotateCcwIcon from "@lucide/svelte/icons/rotate-ccw";
  import SquareIcon from "@lucide/svelte/icons/square";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import XIcon from "@lucide/svelte/icons/x";
  import { dialogs } from "$lib/components/shell/AppDialogs.svelte";
  import { dirKey } from "$lib/gitstore.logic";
  import { t } from "$lib/i18n";
  import { withKey } from "$lib/keys.svelte";
  import { layouts } from "$lib/layouts.svelte";
  import { VIEW_OPEN, back, hasView, nav, switchRepo } from "$lib/nav.svelte";
  import { split } from "$lib/projects.svelte";
  import { restarter, safeMode } from "$lib/safemode";
  import { installDrag, windowOp } from "$lib/shell";
  import { DEPS, installDeps, updates } from "$lib/updates.svelte";
  import { cn } from "$lib/utils";

  let { mac, zoom, onclose, onupdate }: { mac: boolean; zoom: number; onclose: () => void; onupdate: () => void } = $props();

  // Maximiert-Zustand fuers Icon; aendert sich auch per Doppelklick auf die Titelleiste oder Win+Pfeil.
  let maximized = $state(false);
  // Im macOS-Vollbild sind die Ampeln weg, dann kein Platz dafuer freihalten.
  let fullscreen = $state(false);
  const lights = $derived(mac && !fullscreen);
  // Dialoge bleiben darunter (dialog-content.svelte): die Ampeln liegen ueber der Seite und zoomen nicht mit.
  $effect(() => document.documentElement.style.setProperty("--lights", lights ? `${3200 / zoom}px` : "0px"));
  onMount(() => {
    const offDrag = installDrag();
    const win = getCurrentWindow();
    const sync = async () => {
      maximized = await win.isMaximized();
      fullscreen = await win.isFullscreen();
    };
    sync();
    const off = win.onResized(sync);
    return () => (offDrag(), off.then((f) => f()));
  });

  // Name des Layouts, wenn das Projekt eine Ausnahme hat.
  const own = $derived(nav.viewRepo ? layouts.current.projects[dirKey(nav.viewRepo.path)] : undefined);

  type ViewKey = keyof typeof VIEW_OPEN;
  const views = $derived(
    (
      [
        ["Claude", "term", withKey("Claude", "view.claude"), TerminalIcon],
        ["Editor", "edit", withKey("Editor", "view.editor"), FileCodeIcon],
        ["Git", "git", withKey("Git", "view.git"), GitBranchIcon],
      ] as const satisfies readonly (readonly [string, ViewKey, string, typeof TerminalIcon])[]
    ).filter((v) => hasView(v[1])),
  );
</script>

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
      title={withKey(t("Zurück zu den Projekten"), "view.back")}><ArrowLeftIcon class="size-3.5" /> <span class={safeMode ? "max-lg:hidden" : "max-sm:hidden"}>{t("Projekte")}</span></Button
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
        <Badge variant="outline" class="text-muted-foreground text-meta min-w-14 shrink-1000000 gap-1 font-mono" data-drag>
          <GitBranchIcon class="size-3 shrink-0" />
          <span class="truncate" title={nav.viewRepo.branch} data-drag>{nav.viewRepo.branch}</span>
        </Badge>
      {/if}
    </div>
    {#if own !== undefined}
      <IconButton
        size="md"
        class="ml-1"
        label={t("Eigenes Layout: {name}", { name: own || t("Atelier (Standard)") })}
        onclick={() => ((layouts.showTab = true), (dialogs.settings = true))}><LayoutDashboardIcon class="size-3.5" /></IconButton
      >
    {/if}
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
      onclick={onupdate}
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
      onclick={onclose}
      label={t("Schließen")}
      title={undefined}><XIcon class="size-3.5" /></IconButton
    >
  {/if}
</div>
