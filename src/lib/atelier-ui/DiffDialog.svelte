<script lang="ts">
  import { t } from "$lib/i18n";
  // Diff im grossen Dialog; mit step blaettern ←/→ bzw. Knoepfe durch mehrere Dateien. Esc schliesst (bits-ui).
  import type { Snippet } from "svelte";
  import * as Dialog from "./primitives/dialog/index.js";
  import { Button } from "./primitives/button/index.js";
  import DiffView, { type HunkAction } from "$lib/components/git/DiffView.svelte";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";

  let {
    diff,
    title,
    description,
    empty,
    onclose,
    step,
    repo,
    rev,
    onopen,
    actions,
    children,
  }: {
    diff: string | null;
    title: string;
    description?: string;
    empty?: string;
    onclose: () => void;
    step?: (d: 1 | -1) => void;
    /** Zeilen kommentierbar (Review an Claude) */
    repo?: string;
    /** Commit des Diffs; Kommentare beziehen sich dann auf ihn statt auf die Arbeitskopie */
    rev?: string;
    /** Open the file in the editor (see DiffView) */
    onopen?: (path: string, line?: number) => void;
    /** Per-hunk buttons (see DiffView) */
    actions?: HunkAction[];
    children?: Snippet;
  } = $props();

  let content = $state<HTMLElement | null>(null);
  // With actions (e.g. "Zurücksetzen") the first button would get the focus, so a stray Enter would run it:
  // start on the close button instead. Next frame like bits-ui itself, the content is only then in place.
  const autoFocus = (e: Event) => {
    if (!actions?.length) return;
    e.preventDefault();
    requestAnimationFrame(() => content?.querySelector<HTMLElement>('[data-slot="dialog-close"]')?.focus({ preventScroll: true }));
  };

  function onkeydown(e: KeyboardEvent) {
    const d = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!step || !d || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    step(d);
  }
</script>

<Dialog.Root open={diff !== null} onOpenChange={(o) => !o && onclose()}>
  <Dialog.Content bind:ref={content} class="flex h-[80vh] flex-col gap-3 sm:max-w-4xl" {onkeydown} onOpenAutoFocus={autoFocus}>
    <Dialog.Header>
      <div class="flex min-w-0 items-center gap-2 pr-8">
        <Dialog.Title class="min-w-0 truncate pr-0">{title}</Dialog.Title>
        {@render children?.()}
        {#if step}
          <span class="ml-auto flex shrink-0 gap-0.5">
            <Button variant="ghost" size="icon-xs" title={t("Vorherige Datei (←)")} aria-label={t("Vorherige Datei")} onclick={() => step(-1)}
              ><ChevronLeftIcon /></Button
            >
            <Button variant="ghost" size="icon-xs" title={t("Nächste Datei (→)")} aria-label={t("Nächste Datei")} onclick={() => step(1)}
              ><ChevronRightIcon /></Button
            >
          </span>
        {/if}
      </div>
      {#if description}<Dialog.Description class="truncate font-mono text-meta">{description}</Dialog.Description>{/if}
    </Dialog.Header>
    <div class="border-border/60 min-h-0 flex-1 overflow-hidden rounded-lg border">
      <DiffView diff={diff ?? ""} {empty} {repo} {rev} {onopen} {actions} />
    </div>
  </Dialog.Content>
</Dialog.Root>
