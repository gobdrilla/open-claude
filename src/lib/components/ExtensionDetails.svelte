<script lang="ts">
  import { Button, SectionToggle } from "$lib/atelier-ui";
  import { invoke } from "@tauri-apps/api/core";
  import { exts, rescan, type Entry } from "$lib/extensions.svelte";
  import { t } from "$lib/i18n";

  // Settings › Erweiterungen: Version, Quelle, Rechte, Freigaben und Protokoll einer Erweiterung.
  let { e }: { e: Entry } = $props();

  type Info = { source: string; projects: string[]; denied: string[]; tools: string[]; log: boolean };
  let open = $state(false);
  let info = $state<Info | null>(null);
  let error = $state("");
  // Mitgelieferte nur mit Programmrecht. Ein Ordner mit ihrer id hat keine eigenen Freigaben.
  const id = $derived.by(() => {
    if (e.source === "builtin") return e.manifest?.permissions?.process ? e.manifest.id : undefined;
    if (e.source !== "plugin" || !e.removable) return undefined;
    return exts.list.some((x) => x.source === "builtin" && x.manifest?.id === e.folder) ? undefined : e.folder;
  });
  const m = $derived(e.manifest);

  async function load() {
    error = "";
    try {
      if (id) info = await invoke<Info>("app_plugin_info", { id });
    } catch (err) {
      error = String(err);
    }
  }
  // Beim Aufklappen und nach jedem Neueinlesen (Update, Entwicklung).
  $effect(() => {
    e;
    if (open) void load();
  });

  const source = $derived.by(() => {
    if (e.source === "builtin") return t("Mitgeliefert");
    const pin = id ? exts.pins[id] : undefined;
    if (pin) return `${pin.url} @ ${pin.sha}`;
    return info?.source.replace(/^git:/, "") || e.dir;
  });
  const rows = $derived.by(() => {
    const yes = (b: boolean) => (b ? t("ja") : t("nein"));
    const tools = m?.contributes.mcpTools ?? [];
    const out: [string, string][] = [
      [t("Version"), m?.version ?? "?"],
      [t("Quelle"), source ?? ""],
      [t("Eigener Code"), yes(!!m?.main)],
      [t("Programme starten"), yes(!!m?.permissions?.process || !!m?.contributes.languageServers?.length)],
      [t("Werkzeuge für Claude"), tools.map((x) => `${x.name} (${x.readOnly ? t("lesend") : t("schreibend")})`).join(", ") || t("keine")],
    ];
    const servers = m?.contributes.languageServers ?? [];
    if (servers.length) out.push([t("Language-Server"), servers.map((s) => `${s.title} · ${[s.command, ...(s.args ?? [])].join(" ")}`).join("\n")]);
    const languages = m?.contributes.languages ?? [];
    if (languages.length)
      out.push([t("Sprachen"), languages.map((l) => [l.title, [...(l.extensions ?? []), ...(l.filenames ?? [])].join(" "), l.grammar?.scopeName].filter(Boolean).join(" · ")).join("\n")]);
    if (id && info) {
      out.push([t("Freigegebene Projekte"), info.projects.join("\n") || t("keine")]);
      out.push([t("Abgelehnte Projekte"), info.denied.join("\n") || t("keine")]);
      out.push([t("Freigegebene Werkzeuge"), info.tools.join(", ") || t("keine")]);
    }
    return out;
  });

  async function act(command: string) {
    error = "";
    try {
      await invoke(command, { id });
      // Neu einlesen meldet die Erweiterung auch wieder fuer Claude an.
      if (command === "app_plugin_grants_reset") await rescan();
    } catch (err) {
      error = String(err);
    }
  }
</script>

<SectionToggle bind:open variant="item" class="text-muted-foreground text-meta!">{t("Details")}</SectionToggle>
{#if open}
  <div class="text-meta flex flex-col gap-2 px-7 pb-2">
    <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
      {#each rows as [k, v] (k)}
        <dt class="text-muted-foreground">{k}</dt>
        <dd class="wrap-anywhere whitespace-pre-line">{v}</dd>
      {/each}
    </dl>
    {#if id && info}
      <div class="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" disabled={!info.projects.length && !info.denied.length && !info.tools.length} onclick={() => act("app_plugin_grants_reset")}>{t("Freigaben zurücksetzen")}</Button>
        {#if info.log}<Button variant="outline" size="sm" onclick={() => act("app_plugin_log_open")}>{t("Protokoll öffnen")}</Button>{/if}
      </div>
    {/if}
    {#if error}<p class="text-destructive">{error}</p>{/if}
  </div>
{/if}
