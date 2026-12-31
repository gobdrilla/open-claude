<script lang="ts">
  // Panels der Git-Ansicht nach einem dock-Baum. Alle Elemente sind flache Geschwister an berechneten Plaetzen: ein
  // anderes Layout verschiebt sie nur. Einmal gezeigte Panels bleiben gemountet (versteckt), sonst gingen Auswahl,
  // Scrollstand und Formulare verloren.
  import type { Snippet } from "svelte";
  import { Tabs } from "$lib/atelier-ui";
  import Splitter, { stored } from "$lib/components/Splitter.svelte";
  import { groupOf, type Group, type Node, type PanelId } from "$lib/dock";
  import { place, type Box } from "$lib/panelgrid.logic";

  let {
    tree,
    front,
    onfront,
    eager,
    label,
    panel,
    cover,
  }: {
    tree: Node;
    front: (g: Group) => PanelId;
    onfront: (g: Group, p: PanelId) => void;
    /** Sofort mounten, auch wenn verdeckt; alle anderen erst beim ersten Zeigen (Forge-Aufrufe). */
    eager: PanelId[];
    label: (p: PanelId) => { label: string; title: string; count?: number };
    panel: Snippet<[PanelId, boolean]>;
    /** Ersetzt den Inhalt der main-Gruppe (Merge-Editor). */
    cover?: Snippet;
  } = $props();

  let rect = $state<DOMRectReadOnly>();
  let sizes = $state<Record<string, number>>({});
  const plan = $derived(rect && place(tree, rect.width, rect.height, (key) => sizes[key] ?? stored(key, 0)));
  const main = $derived(plan?.cells.find((c) => c.group.main));

  let barH = $state(40);
  // Nur die Sidebar allein kommt ohne Tabs aus, wie bisher.
  const bare = (g: Group) => g.tabs.length === 1 && g.tabs[0] === "git.sidebar";

  // Nur anhaengen: Reihenfolge im DOM bleibt, ein verschobenes Element verloere seinen Scrollstand.
  let mounted = $state<PanelId[]>([]);
  $effect.pre(() => {
    for (const p of [...eager.filter((p) => groupOf(tree, p)), ...(plan?.cells.map((c) => front(c.group)) ?? [])])
      if (!mounted.includes(p)) mounted.push(p);
  });

  const at = (b: Box) => `left:${b.x}px; top:${b.y}px; width:${b.w}px; height:${b.h}px`;
  // Trennlinie rechts bzw. unten, wo ein Nachbar folgt.
  const lines = (b: Box) => ({ r: b.x + b.w < rect!.width - 0.5 ? 1 : 0, b: b.y + b.h < rect!.height - 0.5 ? 1 : 0 });

  function slot(p: PanelId) {
    const cell = plan!.cells.find((c) => c.group.tabs.includes(p));
    if (!cell || front(cell.group) !== p || (cover && cell.group.main)) return null;
    const { r, b } = lines(cell);
    const top = bare(cell.group) ? 0 : barH;
    return { style: `${at({ x: cell.x, y: cell.y + top, w: cell.w - r, h: Math.max(0, cell.h - top - b) })}; reading-order:${cell.order + 1}` };
  }
</script>

{#snippet body(p: PanelId)}
  {@const s = slot(p)}
  <div class="absolute overflow-hidden {s ? '' : 'hidden'}" style={s?.style}>
    {@render panel(p, !!s)}
  </div>
{/snippet}

<div class="relative min-h-0 min-w-0 flex-1 [reading-flow:source-order]" bind:contentRect={rect}>
  {#if plan}
    <!-- DOM-Reihenfolge wie im Standard (Sidebar, Leisten, Inhalt): ohne reading-flow (WebKit) gilt sie fuer Tab. -->
    {#each mounted.filter((p) => p === "git.sidebar") as p (p)}{@render body(p)}{/each}
    {#each plan.handles as h (h.key)}
      <div class="absolute flex {h.axis === 'y' ? 'flex-col' : ''}" style="{at(h)}; reading-order:{h.order}">
        <Splitter
          bind:size={() => sizes[h.key] ?? h.value, (v) => (sizes[h.key] = v)}
          axis={h.axis}
          invert={h.invert}
          min={h.min}
          max={h.max}
          key={h.key}
          measure={() => ({ shown: h.shown, limit: h.limit })}
        />
      </div>
    {/each}
    {#each plan.cells as c (c.group.id)}
      {@const l = lines(c)}
      <div class="border-border/60 pointer-events-none absolute {l.r ? 'border-r' : ''} {l.b ? 'border-b' : ''}" style={at(c)}></div>
      {#if !bare(c.group) && !(cover && c.group.main)}
        <div class="absolute overflow-x-auto [scrollbar-width:none]" style="left:{c.x}px; top:{c.y}px; width:{c.w - l.r}px; reading-order:{c.order}" bind:offsetHeight={barH}>
          <Tabs pill bind:value={() => front(c.group), (p) => onfront(c.group, p)} tabs={c.group.tabs.map((id) => ({ id, ...label(id) }))} />
        </div>
      {/if}
    {/each}
    {#each mounted.filter((p) => p !== "git.sidebar") as p (p)}{@render body(p)}{/each}
    {#if cover && main}
      <div class="absolute" style="{at(main)}; reading-order:{main.order + 1}">{@render cover()}</div>
    {/if}
  {/if}
</div>
