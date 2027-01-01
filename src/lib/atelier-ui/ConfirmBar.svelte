<script lang="ts">
  import { t } from "$lib/i18n";
  import { slide } from "svelte/transition";
  import type { Asker } from "$lib/confirm.svelte";
  import { theme } from "$lib/theme.svelte";
  import { builtinStyle } from "$lib/themes";
  import HoldTheme from "./HoldTheme.svelte";
  import { Button } from "./primitives/button/index.js";

  // Rueckfrage als Leiste im offenen Dialog (siehe Asker). Schliesst sich der Dialog, gilt sie als abgelehnt.
  let { asker, class: className = "" }: { asker: Asker; class?: string } = $props();

  $effect(() => () => asker.q?.done(false));
</script>

{#if asker.q}
  {@const q = asker.q}
  <!-- Built-in colors: the theme's own could paint the command like its background. -->
  <div transition:slide={{ duration: 120 }} onintroend={(e) => e.currentTarget.scrollIntoView({ block: "nearest" })} class="bg-card text-foreground rounded-lg {className}" style={builtinStyle(theme.dark)}>
    <HoldTheme />
    <div
      role="alertdialog"
      class="flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-ui {q.tone !== 'default'
        ? 'bg-destructive/10'
        : 'bg-primary/10'}"
    >
      <div class="min-w-48 flex-1">
        {#if q.title}<p class="font-semibold">{q.title}</p>{/if}
        {#if q.message}<p class="whitespace-pre-line">{q.message}</p>{/if}
        {#each q.items ?? [] as it (it.name)}
          <p><span class="font-medium">{it.name}</span> <span class="text-muted-foreground">{it.detail}</span></p>
        {/each}
      </div>
      <span class="ml-auto flex flex-wrap justify-end gap-1.5">
        <Button variant="ghost" size="sm" onclick={() => q.done(false)}>{q.cancel ?? t("Abbrechen")}</Button>
        <Button variant={q.tone === "default" ? "default" : "destructive"} size="sm" onclick={() => q.done(true)}>{q.action}</Button>
        {#if q.save}<Button size="sm" onclick={async () => q.done(await q.save!.run())}>{q.save.label}</Button>{/if}
      </span>
    </div>
  </div>
{/if}
