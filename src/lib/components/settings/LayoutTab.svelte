<script lang="ts">
  // Einstellungen > Layout: benannte Layouts, Vorschau mit Verschieben (Ziehen oder Menue) und Projektausnahmen.
  // Alles geht ueber die reinen Funktionen in layout.logic.ts; geschrieben wird nur mit changeLayouts().
  import { tick } from "svelte";
  import { DropdownMenu } from "bits-ui";
  import { Button, ConfirmDialog, IconButton, Input, Segmented, Select, SettingRow, SettingsSection, Textarea, menuContent, menuItem, menuSeparator } from "$lib/atelier-ui";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import UndoIcon from "@lucide/svelte/icons/undo-2";
  import { edgeAt, groupOf, groups, panels, FILES, PROBLEMS, SEARCH, type Edge, type Group, type Node, type PanelId } from "$lib/dock";
  import { MOD } from "$lib/editor.logic";
  import { exts, active as activeExts } from "$lib/extensions.svelte";
  import { dirKey } from "$lib/gitstore.logic";
  import { t } from "$lib/i18n";
  import {
    arrangement,
    canHide,
    createLayout,
    deleteLayout,
    editSet,
    effectiveName,
    exportLayout,
    hidePanel,
    importLayout,
    movePanel,
    moves,
    nameError,
    renameLayout,
    resetPanel,
    setActive,
    setOf,
    setProject,
    showHidden,
    standardSet,
    type LayoutSet,
    type Layouts,
    type Move,
    type View,
  } from "$lib/layout.logic";
  import { changeLayouts, layouts, loadLayouts } from "$lib/layouts.svelte";
  import { nav } from "$lib/nav.svelte";
  import { panelInfo } from "$lib/plugins/host.svelte";
  import { panelKey } from "$lib/plugins/manifest";
  import { projects, split } from "$lib/projects.svelte";

  const STANDARD = t("Atelier (Standard)");
  const data = $derived(layouts.current);
  const locked = $derived(!!layouts.problem);
  const names = $derived(Object.keys(data.named));
  const options = $derived([[STANDARD, ""] as const, ...names.map((n) => [n, n] as const)]);

  let selected = $state("");
  let view = $state<View>(nav.view === "edit" ? "editor" : nav.view === "git" ? "git" : "claude");
  // Beim Oeffnen das Layout zeigen, das gerade zu sehen ist.
  void loadLayouts().then(() => (selected = effectiveName(layouts.current, nav.viewRepo?.path ?? null)));
  const set = $derived(setOf(data, selected));
  const custom = $derived(Object.hasOwn(data.named, selected));

  let note = $state("");
  let root = $state<HTMLElement>();
  const q = <T extends HTMLElement>(sel: string) => root?.querySelector<T>(sel);
  const focusSelect = () => q("[data-layout-select] button")?.focus();

  // --- Aendern und Rueckgaengig ----------------------------------------------------------------------------------------

  let history = $state.raw<{ layouts: Layouts; selected: string }[]>([]);
  /** Eine Aenderung; was nichts aendert, kommt nicht in den Verlauf. */
  function change(fn: (l: Layouts) => Layouts) {
    if (locked) return Promise.resolve();
    return changeLayouts((l) => {
      const before = { layouts: l, selected };
      const next = fn(l);
      if (next !== l) history = [...history, before];
      return next;
    });
  }

  async function undo() {
    const last = history.at(-1);
    if (!last || locked) return;
    history = history.slice(0, -1);
    const more = (document.activeElement as HTMLElement | null)?.dataset.more;
    // rev steigt weiter, sonst hielte jemand den alten Stand fuer bekannt.
    await changeLayouts((l) => ((selected = last.selected), { ...last.layouts, rev: l.rev + 1 }));
    note = t("Rückgängig gemacht.");
    // Das Modul wurde neu gezeichnet bzw. der Knopf ist jetzt aus: sonst faellt der Fokus an den Anfang des Dialogs.
    await tick();
    if (more) q(`[data-more="${CSS.escape(more)}"]`)?.focus();
    else if (!history.length) focusSelect();
  }

  /** Das gezeigte Set aendern; Standard selbst bleibt, dann entsteht eine Kopie. */
  async function edit(op: (s: LayoutSet) => LayoutSet, message: string, focus?: PanelId) {
    await change((l) => {
      const next = op(setOf(l, selected));
      const res = editSet(l, selected, next);
      if (res.layouts === l) {
        // Kein Name: Standard ist geaendert worden, aber fuer die Kopie ist kein Platz mehr.
        if (!res.name && JSON.stringify(next) !== JSON.stringify(standardSet())) note = t("Höchstens {n} Layouts", { n: 50 });
        return l;
      }
      note = res.name === selected ? message : `${t("Kopie „{name}“ angelegt; Atelier (Standard) bleibt unverändert.", { name: res.name })} ${message}`;
      selected = res.name;
      // Hat das offene Projekt "Atelier (Standard)" als Ausnahme, ist seine Ansicht gemeint: es bekommt die Kopie, nicht alle.
      const repo = nav.viewRepo?.path;
      return repo && l.projects[dirKey(repo)] === "" ? setProject({ ...res.layouts, active: l.active }, repo, res.name) : res.layouts;
    });
    if (focus) {
      await tick();
      q(`[data-more="${CSS.escape(focus)}"]`)?.focus();
    }
  }

  // --- Namen -----------------------------------------------------------------------------------------------------------

  let naming = $state<"new" | "rename" | null>(null);
  let name = $state("");
  const error = $derived(naming ? nameError(data, name, naming === "rename" ? selected : undefined) : null);

  async function startNaming(kind: "new" | "rename") {
    naming = kind;
    name = kind === "rename" ? selected : "";
    await tick();
    q("[data-name] input")?.focus();
  }

  async function saveName() {
    if (error) return;
    const [kind, to, from] = [naming, name, selected];
    naming = null;
    await change((l) => {
      const next = kind === "new" ? createLayout(l, to, setOf(l, from)) : renameLayout(l, from, to);
      if (next !== l) {
        selected = to;
        note = kind === "new" ? t("Layout „{name}“ angelegt.", { name: to }) : t("Umbenannt in „{name}“.", { name: to });
      }
      return next;
    });
    await tick();
    focusSelect();
  }

  function nameKey(e: KeyboardEvent) {
    if (e.key === "Enter") void saveName();
    else if (e.key === "Escape") {
      // Sonst schliesst Esc die ganzen Einstellungen.
      e.stopPropagation();
      naming = null;
      void tick().then(focusSelect);
    } else return;
    e.preventDefault();
  }

  let deleting = $state(false);
  const users = $derived(Object.values(data.projects).filter((n) => n === selected).length);
  async function remove() {
    deleting = false;
    const gone = selected;
    await change((l) => {
      note = t("Layout „{name}“ gelöscht.", { name: gone });
      selected = l.active === gone ? "" : l.active;
      return deleteLayout(l, gone);
    });
    await tick();
    focusSelect();
  }

  // --- Export und Import (wie bei den Themes: Zwischenablage und Textfeld) ----------------------------------------------

  let importing = $state(false);
  let pasted = $state("");
  let importError = $state("");
  /** Nur ohne Zwischenablage: Text zum Selbstkopieren. */
  let exported = $state("");

  async function doExport() {
    const text = exportLayout(selected, set);
    exported = "";
    await navigator.clipboard.writeText(text).then(
      () => (note = t("Layout als JSON in die Zwischenablage kopiert.")),
      () => ((exported = text), (note = t("Zwischenablage nicht verfügbar."))),
    );
  }

  async function doImport() {
    importError = "";
    await change((l) => {
      const res = importLayout(l, pasted);
      if ("error" in res) {
        importError = res.error;
        return l;
      }
      const asked = String(JSON.parse(pasted).name).trim();
      note =
        res.name === asked
          ? t("„{name}“ importiert.", { name: res.name })
          : t("Als „{name}“ importiert, „{old}“ bleibt unberührt.", { name: res.name, old: asked });
      selected = res.name;
      importing = false;
      pasted = "";
      return res.layouts;
    });
  }

  // --- Module ----------------------------------------------------------------------------------------------------------

  const NAMES: Record<string, string> = {
    term: t("Claude-Terminal"),
    activity: t("Aktivität"),
    [FILES]: t("Dateien"),
    [SEARCH]: t("Suche"),
    [PROBLEMS]: t("Probleme"),
    "git.sidebar": t("Seitenleiste"),
    "git.changes": t("Änderungen"),
    "git.history": t("Verlauf"),
    "git.releases": "Releases",
    "git.ci": "CI",
    "git.unity": "Unity",
  };
  function title(p: PanelId) {
    if (Object.hasOwn(NAMES, p)) return NAMES[p];
    exts.list; // panelInfo haengt an der Liste der Erweiterungen
    return panelInfo(p)?.title ?? t("{id} (nicht verfügbar)", { id: p.replace(/^plugin:/, "") });
  }
  const groupName = (g: Group, without?: PanelId) => {
    if (g.main && view === "editor") return t("Dateibereich");
    const first = g.tabs.find((p) => p !== without);
    return first ? title(first) : "";
  };

  const EDGES: Record<Edge, string> = { left: t("Links von {name}"), right: t("Rechts von {name}"), top: t("Über {name}"), bottom: t("Unter {name}") };
  const OUTER: Record<Edge, string> = { left: t("Ganz links"), right: t("Ganz rechts"), top: t("Ganz oben"), bottom: t("Ganz unten") };
  const SIDES: Record<Edge, string> = { left: t("Links"), right: t("Rechts"), top: t("Oben"), bottom: t("Unten") };
  function moveLabel(p: PanelId, m: Move) {
    if (view === "claude") return SIDES[m.at as Edge];
    if (m.group === null) return OUTER[m.at as Edge];
    const to = groups(set[view]).find((g) => g.id === m.group)!;
    if (typeof m.at !== "number") return EDGES[m.at].replace("{name}", groupName(to, p));
    if (!to.tabs.includes(p)) return t("Als Tab zu {name}", { name: groupName(to) });
    return m.at < to.tabs.indexOf(p) ? t("Tab weiter nach vorn") : t("Tab weiter nach hinten");
  }

  const move = (p: PanelId, m: Move) => edit((s) => movePanel(s, view, p, m.group, m.at), t("{panel}: {target}", { panel: title(p), target: moveLabel(p, m) }), p);
  const hide = (p: PanelId) => edit((s) => hidePanel(s, view, p), t("{panel} ausgeblendet.", { panel: title(p) }), p);
  const show = (p: PanelId) => edit((s) => showHidden(s, p), t("{panel} eingeblendet.", { panel: title(p) }), p);
  const reset = (p: PanelId) => edit((s) => resetPanel(s, view, p), t("{panel} zurückgesetzt.", { panel: title(p) }), p);
  const resettable = (p: PanelId) => {
    const next = resetPanel(set, view, p);
    return arrangement(next[view]) !== arrangement(set[view]) || (next.hidden?.length ?? 0) !== (set.hidden?.length ?? 0);
  };

  const hidden = $derived(view === "git" ? (set.hidden ?? []) : []);
  /** Erweiterungs-Panels, die in keiner Vorlage stehen: sie liegen dort, wo ihre area sie hinlegt. */
  const loose = $derived(
    view === "editor"
      ? activeExts()
          .flatMap((m) => (m.contributes.panels ?? []).map((p) => panelKey(m.id, p.id)))
          .filter((p) => !panels(set.editor).includes(p))
      : [],
  );

  // --- Ziehen (Zeiger-Ereignisse; HTML5-Drag-and-drop geht in WebView2 hier nicht, siehe Dock.svelte) --------------------

  type Drop = { hide: true } | { hide?: false; group: string | null; at: Edge | number; style: string; text: string };
  let preview = $state<HTMLElement>();
  let drag = $state<{ id: PanelId; x: number; y: number; on: boolean } | null>(null);
  let drop = $state<Drop | null>(null);
  /** Rand der Vorschau, der als Aussenkante der Ansicht zaehlt. */
  const BAND = 14;

  function aim(x: number, y: number): Drop | null {
    if (!preview || !drag) return null;
    const p = drag.id;
    const inside = (r: DOMRect) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    const strip = q("[data-hide]");
    if (strip && inside(strip.getBoundingClientRect())) return canHide(view, p) && groupOf(set[view], p) ? { hide: true } : null;
    const box = preview.getBoundingClientRect();
    if (!inside(box)) return null;
    const area = (l: number, t: number, w: number, h: number) => `left:${l - box.left}px;top:${t - box.top}px;width:${w}px;height:${h}px`;
    const target = (group: string | null, at: Edge | number, style: string): Drop | null => {
      const next = movePanel(set, view, p, group, at);
      if (next === set || arrangement(next[view]) === arrangement(set[view])) return null;
      return { group, at, style, text: moveLabel(p, { group, at }) };
    };
    const half = (r: DOMRect, edge: Edge | null) => {
      const w = edge === "left" || edge === "right" ? r.width / 2 : r.width;
      const h = edge === "top" || edge === "bottom" ? r.height / 2 : r.height;
      return area(edge === "right" ? r.right - w : r.left, edge === "bottom" ? r.bottom - h : r.top, w, h);
    };
    const near: [number, Edge][] = [[x - box.left, "left"], [box.right - x, "right"], [y - box.top, "top"], [box.bottom - y, "bottom"]];
    const [d, outer] = near.reduce((a, b) => (b[0] < a[0] ? b : a));
    if (d < BAND) return target(null, outer, half(box, outer));
    for (const el of preview.querySelectorAll<HTMLElement>("[data-g]")) {
      const r = el.getBoundingClientRect();
      if (!inside(r)) continue;
      const bar = el.querySelector("[data-bar]")?.getBoundingClientRect();
      if (bar && inside(bar)) {
        const chips = [...el.querySelectorAll("[data-chip]")].map((c) => c.getBoundingClientRect());
        const index = chips.filter((c) => y > c.bottom || (y >= c.top && x > c.left + c.width / 2)).length;
        const at = chips[index];
        const last = chips.at(-1);
        return target(el.dataset.g!, index, at ? area(at.left - 3, at.top, 3, at.height) : area(last?.right ?? bar.left, last?.top ?? bar.top, 3, last?.height ?? bar.height));
      }
      const edge = edgeAt(x - r.left, y - r.top, r.width, r.height);
      return target(el.dataset.g!, edge ?? Infinity, half(r, edge));
    }
    return null;
  }

  function down(e: PointerEvent, id: PanelId) {
    if (locked || e.button !== 0 || (e.target as Element).closest("button")) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag = { id, x: e.clientX, y: e.clientY, on: false };
  }
  function pointermove(e: PointerEvent) {
    if (!drag) return;
    if (!drag.on && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return;
    drag.on = true;
    drop = aim(e.clientX, e.clientY);
  }
  function up() {
    const [d, to] = [drag, drop];
    drag = drop = null;
    if (!d?.on || !to) return;
    if (to.hide) void hide(d.id);
    else void move(d.id, to);
  }
  const cancel = () => (drag = drop = null);

  // --- Projektausnahmen ------------------------------------------------------------------------------------------------

  const known = $derived(new Map(projects.repos.map((r) => [dirKey(r.path), r])));
  const label = (key: string) => {
    const r = known.get(key);
    return r ? split(r.rel)[1] || r.path : key;
  };
  const exceptions = $derived(Object.entries(data.projects).sort(([a], [b]) => label(a).localeCompare(label(b))));
  const free = $derived(
    [...known]
      .filter(([key]) => !Object.hasOwn(data.projects, key))
      .map(([key, r]) => [`${label(key)} — ${r.path}`, r.path] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  let newRepo = $state("");
  let newLayout = $state("");

  async function assign(repo: string, to: string | null, message: string) {
    await change((l) => {
      const next = setProject(l, repo, to);
      if (next !== l) note = message;
      return next;
    });
  }
  async function addException() {
    const repo = newRepo;
    newRepo = "";
    await assign(repo, newLayout, t("{project} nutzt jetzt „{name}“.", { project: label(dirKey(repo)), name: newLayout || STANDARD }));
  }
</script>

<svelte:window
  onkeydowncapture={(e) => {
    if (!drag || e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    cancel();
  }}
  onkeydown={(e) => {
    if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "z") return;
    if (deleting || (e.target as Element).closest?.("input, textarea, [contenteditable]")) return;
    e.preventDefault();
    void undo();
  }}
/>

{#snippet chip(p: PanelId)}
  {@const fixed = view === "claude" && p === "term"}
  <!-- Ziehen ist nur die Abkuerzung, alles kann auch das Menue. -->
  <div
    role="group"
    aria-label={title(p)}
    data-chip={p}
    class="border-border bg-secondary text-ui flex h-6 max-w-full min-w-0 touch-none items-center gap-0.5 rounded border pl-1.5 select-none
      {fixed || locked ? 'pr-1.5' : 'cursor-grab pr-0.5'} {drag?.on && drag.id === p ? 'opacity-40' : ''}"
    title={fixed ? t("{name}: bleibt an seinem Platz", { name: title(p) }) : title(p)}
    onpointerdown={(e) => !fixed && down(e, p)}
    onpointermove={pointermove}
    onpointerup={up}
    onlostpointercapture={cancel}
  >
    <span class="truncate">{title(p)}</span>
    {#if !fixed && !locked}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}
            <IconButton {...props} data-more={p} size="xs" label={t("{name} verschieben", { name: title(p) })}><EllipsisIcon class="size-3" /></IconButton>
          {/snippet}
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <!-- Nach einer Aenderung setzt edit() den Fokus selbst. -->
          <DropdownMenu.Content class="{menuContent} max-h-(--bits-dropdown-menu-content-available-height) max-w-72 overflow-y-auto" sideOffset={4} collisionPadding={8}>
            {#if hidden.includes(p)}
              <DropdownMenu.Item class={menuItem} onSelect={() => show(p)}>{t("Einblenden")}</DropdownMenu.Item>
              <DropdownMenu.Separator class={menuSeparator} />
            {/if}
            <DropdownMenu.Group>
              <DropdownMenu.GroupHeading class="text-muted-foreground text-meta px-2 pt-1 pb-0.5 uppercase">{t("Verschieben nach …")}</DropdownMenu.GroupHeading>
              {#each moves(set, view, p) as m (`${m.group}/${m.at}`)}
                <DropdownMenu.Item class={menuItem} onSelect={() => move(p, m)}><span class="truncate">{moveLabel(p, m)}</span></DropdownMenu.Item>
              {/each}
            </DropdownMenu.Group>
            {@const out = canHide(view, p) && !!groupOf(set[view], p)}
            {@const back = resettable(p)}
            {#if out || back}<DropdownMenu.Separator class={menuSeparator} />{/if}
            {#if out}<DropdownMenu.Item class={menuItem} onSelect={() => hide(p)}>{t("Ausblenden")}</DropdownMenu.Item>{/if}
            {#if back}
              <DropdownMenu.Item class={menuItem} onSelect={() => reset(p)}>{p.startsWith("plugin:") ? t("Festen Platz entfernen") : t("An den Standardplatz")}</DropdownMenu.Item>
            {/if}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    {/if}
  </div>
{/snippet}

{#snippet node(n: Node, grow: number)}
  {#if n.kind === "split"}
    <div class="flex min-h-0 min-w-0 gap-1.5 {n.axis === 'y' ? 'flex-col' : ''}" style="flex:{grow} 1 0">
      {#each n.children as child, i (i)}{@render node(child, n.sizes[i])}{/each}
    </div>
  {:else}
    <div
      data-g={n.id}
      class="border-border bg-card flex min-h-14 flex-col gap-1 overflow-hidden rounded-md border p-1 {view === 'editor' ? 'min-w-28' : 'min-w-32'} {drag?.on ? 'border-primary/60 border-dashed' : ''}"
      style="flex:{grow} 1 0"
    >
      <div data-bar class="flex flex-wrap gap-1">
        {#each n.tabs as p (p)}{@render chip(p)}{/each}
      </div>
      {#if n.main && view === "editor"}
        <div class="text-muted-foreground bg-muted/40 text-meta grid min-h-6 flex-1 place-items-center rounded text-center">{t("Dateibereich (fest)")}</div>
      {/if}
    </div>
  {/if}
{/snippet}

<div bind:this={root} class="flex flex-col gap-5">
  {#if layouts.problem}
    <p class="text-warning text-ui" role="alert">
      {layouts.problem === "newer"
        ? t("Die Layouts stammen aus einer neueren Version von Atelier. Sie bleiben unangetastet; ändern lässt sich hier nichts.")
        : t("Die Layouts ließen sich nicht laden. Es gilt der Standard; ändern lässt sich hier nichts.")}
    </p>
  {/if}
  {#if layouts.saveError}
    <p class="text-destructive text-ui wrap-anywhere" role="alert">{t("Layouts nicht gespeichert: {error}", { error: layouts.saveError })}</p>
  {/if}

  <SettingsSection title="Layout">
    <div class="flex flex-wrap items-center gap-2 px-2 py-1.5">
      <div data-layout-select class="flex min-w-0 max-[560px]:max-w-full">
        <Select class="max-w-56 min-w-36 max-[560px]:min-w-0" value={selected} {options} title={selected || STANDARD} aria-label="Layout" onchange={(v) => ((selected = v), (naming = null), (note = ""))} />
      </div>
      <Button variant="outline" size="sm" disabled={locked} onclick={() => startNaming("new")}>{t("Neu")}</Button>
      <Button variant="outline" size="sm" disabled={locked || !custom} onclick={() => startNaming("rename")}>{t("Umbenennen")}</Button>
      <Button variant="outline" size="sm" disabled={locked || !custom} onclick={() => (deleting = true)}>{t("Löschen")}</Button>
    </div>
    {#if naming}
      <div data-name class="flex flex-col gap-1 px-2 py-1.5">
        <div class="flex items-center gap-2">
          <Input
            density="sm"
            class="min-w-0 flex-1"
            bind:value={name}
            onkeydown={nameKey}
            aria-label={naming === "new" ? t("Name des neuen Layouts") : t("Neuer Name")}
            aria-invalid={!!error && !!name}
            aria-describedby="layout-name-error"
          />
          <Button size="sm" disabled={!!error} onclick={saveName}>{naming === "new" ? t("Anlegen") : t("Umbenennen")}</Button>
          <Button variant="ghost" size="sm" onclick={() => (naming = null)}>{t("Abbrechen")}</Button>
        </div>
        <p id="layout-name-error" class="text-destructive text-meta">{name ? error : ""}</p>
      </div>
    {/if}
    <SettingRow
      label={t("Für alle Projekte")}
      description={custom ? undefined : t("Eingebaut und unveränderlich: Die erste Änderung legt eine Kopie an.")}
    >
      {#if data.active === selected}
        <span class="text-muted-foreground text-meta">{t("Aktiv")}</span>
      {:else}
        <Button
          size="sm"
          disabled={locked}
          onclick={() => change((l) => ((note = t("„{name}“ gilt jetzt für alle Projekte.", { name: selected || STANDARD })), setActive(l, selected)))}
          >{t("Verwenden")}</Button
        >
      {/if}
    </SettingRow>
  </SettingsSection>

  <section class="flex flex-col gap-2">
    <div class="flex flex-wrap items-center gap-2">
      <Segmented label={t("Ansicht")} value={view} options={[["Claude", "claude"], ["Editor", "editor"], ["Git", "git"]] as const} onchange={(v: View) => ((view = v), (note = ""))} />
      <span class="flex-1"></span>
      <Button variant="outline" size="sm" disabled={locked || !history.length} onclick={undo} title={t("Rückgängig ({key})", { key: `${MOD}+Z` })}>
        <UndoIcon class="size-3.5" />{t("Rückgängig")}
      </Button>
      <Button variant="outline" size="sm" disabled={locked || !custom} onclick={() => edit(() => standardSet(), t("Ganzes Layout zurückgesetzt."))}>{t("Alles zurücksetzen")}</Button>
    </div>
    <!-- Ueber der Vorschau, damit die Meldung nach einem Zug sichtbar bleibt; ohne Meldung steht hier die Anleitung. -->
    <p class="text-muted-foreground text-meta min-h-4 wrap-anywhere" role="status">
      {note || (view === "claude" ? t("Das Terminal bleibt; die Aktivität liegt an einer seiner Seiten.") : t("Module ziehen oder über ⋯ verschieben. Esc bricht das Ziehen ab."))}
    </p>
    <div class="overflow-x-auto">
      <div bind:this={preview} class="bg-muted/30 relative flex h-56 p-3.5 {view === 'claude' ? 'min-w-[17rem]' : 'min-w-[24rem]'} rounded-lg {drag?.on ? 'ring-primary/50 ring-1' : ''}">
        {@render node(set[view], 1)}
        {#if drop && !drop.hide}
          <div class="bg-primary/20 border-primary pointer-events-none absolute z-10 grid place-items-center rounded border-2" style={drop.style} data-drop={drop.text}>
            <span class="bg-popover text-popover-foreground text-meta rounded px-1.5 py-0.5 whitespace-nowrap shadow">{drop.text}</span>
          </div>
        {/if}
      </div>
    </div>
    {#if view === "git"}
      <div data-hide class="border-border flex min-h-9 flex-wrap items-center gap-1.5 rounded-lg border border-dashed px-2 py-1 {drop?.hide ? 'bg-primary/20 border-primary' : ''}">
        <span class="text-muted-foreground text-meta">{t("Ausgeblendet:")}</span>
        {#each hidden as p (p)}{@render chip(p)}{:else}<span class="text-muted-foreground text-meta">{drag?.on ? t("hierher ziehen") : t("nichts")}</span>{/each}
      </div>
    {/if}
    {#if loose.length}
      <div class="border-border flex min-h-9 flex-wrap items-center gap-1.5 rounded-lg border border-dashed px-2 py-1">
        <span class="text-muted-foreground text-meta">{t("Erweiterungs-Panels ohne festen Platz:")}</span>
        {#each loose as p (p)}{@render chip(p)}{/each}
      </div>
    {/if}
  </section>

  <SettingsSection title={t("Projekte mit eigenem Layout")}>
    {#each exceptions as [key, own] (key)}
      {@const gone = !known.has(key)}
      <div class="flex flex-wrap items-center gap-2 px-2 py-1.5">
        <div class="min-w-32 flex-1" title={known.get(key)?.path ?? key}>
          <div class="text-ui truncate">{label(key)}</div>
          {#if gone}<div class="text-muted-foreground text-meta">{t("nicht mehr in der Projektliste")}</div>{/if}
        </div>
        <Select
          class="max-w-44"
          value={own}
          {options}
          disabled={locked}
          title={own || STANDARD}
          aria-label={t("Layout für {project}", { project: label(key) })}
          onchange={(v) => assign(key, v, t("{project} nutzt jetzt „{name}“.", { project: label(key), name: v || STANDARD }))}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={locked}
          aria-label={t("Zurück zum globalen Layout: {project}", { project: label(key) })}
          onclick={async () => {
            await assign(key, null, t("{project} folgt wieder dem globalen Layout.", { project: label(key) }));
            await tick();
            focusSelect();
          }}>{t("Zurück zum globalen Layout")}</Button
        >
      </div>
    {:else}
      <p class="text-muted-foreground text-meta px-2 py-2">{t("Alle Projekte folgen dem globalen Layout.")}</p>
    {/each}
    <div class="flex flex-wrap items-center gap-2 px-2 py-1.5">
      <Select class="max-w-56 min-w-32 max-[560px]:min-w-0" bind:value={newRepo} options={free} disabled={locked || !free.length} placeholder={t("Projekt wählen")} aria-label={t("Projekt für die Ausnahme")} />
      <Select class="max-w-44" bind:value={newLayout} {options} disabled={locked} title={newLayout || STANDARD} aria-label={t("Layout der Ausnahme")} />
      <Button variant="outline" size="sm" disabled={locked || !newRepo} onclick={addException}>{t("Ausnahme hinzufügen")}</Button>
    </div>
  </SettingsSection>

  <SettingsSection title={t("Export und Import")}>
    <div class="flex flex-wrap items-center gap-2 px-2 py-1.5">
      <Button variant="outline" size="sm" onclick={doExport}>{t("Exportieren")}</Button>
      <Button variant="outline" size="sm" disabled={locked} aria-expanded={importing} onclick={() => ((importing = !importing), (importError = note = exported = ""))}>{t("Importieren")}</Button>
    </div>
    {#if exported}
      <div class="px-2 py-2">
        <Textarea readonly value={exported} class="h-24 font-mono text-meta" aria-label={t("Layout-JSON")} />
      </div>
    {/if}
    {#if importing}
      <div class="flex flex-col gap-1.5 px-2 py-2">
        <Textarea bind:value={pasted} class="max-h-40 min-h-24 font-mono text-meta" placeholder={t("Layout-JSON hier einfügen")} aria-label={t("Layout-JSON")} />
        {#if importError}<p class="text-destructive text-meta" role="alert">{importError}</p>{/if}
        <Button size="sm" class="self-end" disabled={!pasted.trim()} onclick={doImport}>{t("Übernehmen")}</Button>
      </div>
    {/if}
  </SettingsSection>
</div>

<ConfirmDialog
  open={deleting}
  title={t("Layout „{name}“ löschen?", { name: selected })}
  message={users
    ? t("{n} Projekt(e) mit diesem Layout folgen danach wieder dem globalen Layout.", { n: users })
    : data.active === selected
      ? t("Danach gilt wieder Atelier (Standard).")
      : t("Das lässt sich hier mit „Rückgängig“ zurückholen.")}
  action={t("Löschen")}
  onconfirm={remove}
  oncancel={() => (deleting = false)}
/>
