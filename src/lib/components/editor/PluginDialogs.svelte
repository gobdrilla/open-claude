<script lang="ts">
  // Eingabe- und Auswahldialog fuer ctx.ui.prompt/pick der Erweiterungen (Zustand in $lib/plugins/ui.svelte); haengt global in shell/AppDialogs.svelte.
  import { Command, PromptDialog } from "$lib/atelier-ui";
  import { fuzzy } from "$lib/fuzzy";
  import { pluginUi } from "$lib/plugins/ui.svelte";
  import { t } from "$lib/i18n";

  const p = $derived(pluginUi.prompt);
  const pk = $derived(pluginUi.pick);
  let query = $state("");

  const close = (v: { resolve: (x: never) => void } | null, result: unknown, key: "prompt" | "pick") => {
    v?.resolve(result as never);
    pluginUi[key] = null;
  };

  const hits = $derived.by(() => {
    const q = query.trim();
    return (pk?.items ?? [])
      .flatMap((item) => {
        const m = fuzzy(`${item.label} ${item.description ?? ""}`, q);
        return m ? [{ item, score: m.score }] : [];
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 100)
      .map((h) => h.item);
  });

  $effect(() => {
    if (pk) query = "";
  });
</script>

{#if p}
  <PromptDialog
    open
    title={p.title}
    placeholder={p.placeholder}
    bind:value={p.value}
    onsubmit={() => close(p, p.value, "prompt")}
    oncancel={() => close(p, undefined, "prompt")}
  />
{/if}

<Command.Dialog
  open={!!pk}
  onOpenChange={(o) => !o && pk && close(pk, undefined, "pick")}
  shouldFilter={false}
  title={t("Auswahl")}
  description={t("Eintrag einer Erweiterung wählen")}
>
  <Command.Input bind:value={query} placeholder={pk?.placeholder ?? t("Suchen …")} />
  <Command.List>
    <Command.Empty>{t("Nichts gefunden.")}</Command.Empty>
    {#each hits as item, i (i)}
      <Command.Item value={`${i}:${item.label}`} onSelect={() => pk && close(pk, item, "pick")}>
        <span class="truncate">{item.label}</span>
        <span class="text-muted-foreground min-w-0 flex-1 truncate text-ui">{item.description ?? ""}</span>
      </Command.Item>
    {/each}
  </Command.List>
</Command.Dialog>
