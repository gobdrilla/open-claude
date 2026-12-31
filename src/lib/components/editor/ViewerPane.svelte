<script lang="ts">
  // Datei in der Ansicht einer Erweiterung (contributes.viewers): ein Container, in den der Viewer rendert (siehe plugins/host.svelte.ts).
  // Aendert sich die Datei auf der Platte, steigt s.viewing[path] (Polling): der Viewer wird mit neuer URL neu eingehaengt.
  import { untrack } from "svelte";
  import { Empty } from "$lib/atelier-ui";
  import { editor } from "$lib/editor.svelte";
  import { mountViewer, plugins, viewerFor } from "$lib/plugins/host.svelte";

  let { repo, path }: { repo: string; path: string } = $props();

  const s = $derived(editor(repo));
  const owner = $derived(viewerFor(path)?.pluginId ?? "");
  let el = $state<HTMLDivElement>();
  let error = $state("");

  $effect(() => {
    if (!el) return;
    // Plugin gestoppt (Update): neu einhaengen; mtime geaendert: neue URL.
    void plugins.gen[owner];
    const mtime = s.viewing[path];
    error = "";
    return untrack(() => mountViewer(path, el!, repo, mtime, (m) => (error = m)));
  });
</script>

<div data-ui="editor.viewer" bind:this={el} data-viewer-pane={path} class="text-ui h-full min-h-0 overflow-auto {error ? 'hidden' : ''}"></div>
{#if error}<Empty>{error}</Empty>{/if}
