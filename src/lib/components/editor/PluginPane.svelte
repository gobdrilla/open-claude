<script lang="ts">
  // Panel einer Erweiterung (API v2): ein Container, in den die Mount-Funktion des Plugins rendert (siehe plugins/host.svelte.ts).
  // Das Dock haengt inaktive Tabs aus; die Aufraeumfunktion des Plugins laeuft dann, beim Aktivieren wird neu eingehaengt.
  import { untrack } from "svelte";
  import { Empty } from "$lib/atelier-ui";
  import { mountPanel, plugins } from "$lib/plugins/host.svelte";
  import { splitPanelKey } from "$lib/plugins/manifest";

  let { repo, id }: { repo: string; id: string } = $props();

  let el = $state<HTMLDivElement>();
  let error = $state("");

  // untrack: mountPanel liest die Erweiterungsliste; nur Projekt und Panel sollen neu einhaengen.
  $effect(() => {
    if (!el) return;
    // Wird das Plugin gestoppt (Update), zaehlt gen hoch: neu einhaengen, das Plugin startet dabei frisch.
    void plugins.gen[splitPanelKey(id)?.[0] ?? ""];
    error = "";
    return untrack(() => mountPanel(id, el!, repo, (m) => (error = m)));
  });
</script>

<div data-ui="editor.plugin" bind:this={el} data-plugin-pane={id} tabindex="-1" class="text-ui h-full min-h-0 overflow-auto p-2 outline-none focus-visible:bg-none {error ? 'hidden' : ''}"></div>
{#if error}<Empty>{error}</Empty>{/if}
