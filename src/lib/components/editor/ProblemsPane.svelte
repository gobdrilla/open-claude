<script lang="ts">
  // Probleme: Befunde der Language-Server ueber alle Dateien des Projekts. Klick springt hin, "An Claude" erwaehnt die Zeilen.
  // Haelt keinen Zustand: die Befunde liegen in $lib/lsp.svelte.
  import { Button, Empty, TextButton } from "$lib/atelier-ui";
  import AtSignIcon from "@lucide/svelte/icons/at-sign";
  import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
  import CircleXIcon from "@lucide/svelte/icons/circle-x";
  import InfoIcon from "@lucide/svelte/icons/info";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import { allowLsp, editor, open, peek } from "$lib/editor.svelte";
  import { mentionLines } from "$lib/ide.svelte";
  import LoaderIcon from "@lucide/svelte/icons/loader-circle";
  import { lsp, scanProject } from "$lib/lsp.svelte";
  import { core, problems, SCAN_MAX } from "$lib/lsp.logic";
  import { t } from "$lib/i18n";
  import { mergeDiags } from "$lib/plugins/edits";
  import { pluginDiags, projectChecks, runProjectCheck } from "$lib/plugins/diag.svelte";
  import { commandButton } from "$lib/plugins/host.svelte";
  import { untrack } from "svelte";

  let { repo }: { repo: string } = $props();

  // Befunde der Language-Server und der Erweiterungen (ctx.editor.setDiagnostics).
  const list = $derived(problems(mergeDiags(lsp.diags, pluginDiags), repo));
  const scan = $derived(lsp.scan[repo]);
  // Projektpruefungen der Erweiterungen (ctx.editor.registerProjectCheck), neben der eingebauten.
  const notes = $derived(projectChecks.flatMap((c) => (c.by[repo] ? [{ plugin: c.plugin, ...c.by[repo] }] : [])));
  const busy = $derived(scan?.busy || notes.some((n) => n.busy));
  // peek, nie editor(): beim Schliessen des Projekts laufen die Effekte noch einmal, editor() legte es wieder an.
  $effect(() => {
    if (!peek(repo)) return;
    for (const c of projectChecks) if (!c.by[repo]) untrack(() => void runProjectCheck(c, repo));
  });

  // Sichtbar: ganzes Projekt pruefen lassen (einmal je Projekt, danach haelt der Platten-Abgleich es aktuell).
  $effect(() => {
    if (peek(repo)?.lsp && !lsp.scan[repo]) void scanProject(repo);
  });
</script>

<div class="flex h-full min-h-0 flex-col">
{#if busy || scan?.capped}
  <p class="text-muted-foreground flex items-center gap-1.5 px-2 py-1 text-meta" role="status">
    {#if busy}<LoaderIcon class="size-3 animate-spin" /> {t("Prüfe das ganze Projekt …")}
    {:else}{t("Nur die ersten {max} Dateien geprüft, {more} weitere nicht.", { max: SCAN_MAX, more: scan!.capped })}{/if}
  </p>
{/if}
{#each notes as n, i (i)}
  {#if n.message}
    {@const button = n.command ? commandButton(n.plugin, n.command, repo) : undefined}
    <div class="flex flex-wrap items-center gap-1.5 px-2 py-1 text-meta" role="status">
      <span class="text-muted-foreground min-w-0 flex-1 break-words">{n.message}</span>
      {#if button}<Button size="xs" variant="outline" onclick={button.run}>{button.name}</Button>{/if}
    </div>
  {/if}
{/each}

{#if !core.off() && !editor(repo).lsp && !list.length}
  <!-- Einziger Rueckweg nach "Nicht fuer dieses Projekt" im Datei-Banner. -->
  <Empty icon={CircleAlertIcon}>
    {t("Language-Server sind aus. Sie führen Projektcode aus.")}
    {#snippet action()}<Button size="xs" variant="outline" onclick={() => allowLsp(repo)}>{t("Aktivieren")}</Button>{/snippet}
  </Empty>
{:else if !list.length}
  <!-- Eine Pruefung mit Knopf (z. B. "erlauben") hat nichts geprueft: nicht behaupten, es gaebe keine Probleme. -->
  {#if !notes.some((n) => n.message && n.command)}<Empty icon={CircleAlertIcon}>{busy ? t("Noch keine Probleme gefunden.") : t("Keine Probleme im Projekt.")}</Empty>{/if}
{:else}
  <ul class="min-h-0 flex-1 overflow-y-auto py-0.5 text-ui" aria-label={t("Probleme")}>
    {#each list as { path, d }, i (i)}
      {@const line = d.range.start.line}
      <li class="group hover:bg-accent flex items-center gap-1.5 pr-1 pl-2">
        {#if (d.severity ?? 1) === 1}<CircleXIcon class="text-destructive size-3.5 shrink-0" />
        {:else if d.severity === 2}<TriangleAlertIcon class="text-warning size-3.5 shrink-0" />
        {:else}<InfoIcon class="text-muted-foreground size-3.5 shrink-0" />{/if}
        <!-- File name only: the full path took the room and cut the message to a few words; the tooltip has both. -->
        <TextButton tone="plain" class="min-w-0 flex-1 items-baseline gap-2 py-0.5" title={`${d.message}\n${path}:${line + 1}`} onclick={() => open(repo, path, line + 1)}>
          <span class="truncate">{d.message}</span>
          <span class="text-muted-foreground shrink-0 font-mono text-meta">{path.split("/").pop()}:{line + 1}</span>
        </TextButton>
        <Button
          variant="quiet"
          size="xs"
          class="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          title={t("Zeilen als @-Erwähnung an Claude")}
          onclick={() => mentionLines(repo, path, line, d.range.end.line)}><AtSignIcon /> {t("An Claude")}</Button
        >
      </li>
    {/each}
  </ul>
{/if}
</div>
