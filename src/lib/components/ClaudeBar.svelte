<script lang="ts">
  import { invoke } from "@tauri-apps/api/core";
  import { onMount } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import PlugIcon from "@lucide/svelte/icons/plug";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import Share2Icon from "@lucide/svelte/icons/share-2";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import SparklesIcon from "@lucide/svelte/icons/sparkles";
  import { Button, Select } from "$lib/atelier-ui";
  import { MODES } from "$lib/claudemode";
  import { typeCommand } from "$lib/claudecmd";
  import { t } from "$lib/i18n";
  import { withKey } from "$lib/keys.svelte";

  const mac = navigator.userAgent.includes("Mac");

  // Steuert claude im Terminal: Slash-Commands gehen ueber die atelier-Mod (claude_command), der Modus per Umschalt+Tab.
  // mode: aus der Terminal-Fusszeile (Terminal.svelte), undefined bis claude sie zeigt
  // guest: claude runs at the host, so only the view actions on the right are shown.
  // share/onnew/onskills: missing = not offered for this session (guest, group, no project).
  let {
    id,
    mode,
    footerEffort,
    guest = false,
    side,
    ontoggleside,
    share,
    onnew,
    onskills,
    onsettings,
    onrestart,
  }: {
    id: string;
    mode?: string;
    /** Denk-Stufe aus der Terminal-Fusszeile; gilt, bis die Mod sie selbst meldet. */
    footerEffort?: string;
    guest?: boolean;
    side: boolean;
    ontoggleside: () => void;
    share?: { on: boolean; guests: number; open: () => void };
    /** now: Strg/Cmd+Klick, ohne Projektwahl im selben Projekt. */
    onnew?: (now: boolean) => void;
    onskills?: () => void;
    onsettings: () => void;
    /** Restart claude in this mode with --resume (modes with a start flag, see RESTART). */
    onrestart?: (mode: string) => void;
  } = $props();

  const MODELS = [
    ["Fable", "fable"],
    ["Opus", "opus"],
    ["Sonnet", "sonnet"],
    ["Haiku", "haiku"],
  ] as const;
  const EFFORT = [
    [t("Niedrig"), "low"],
    [t("Mittel"), "medium"],
    [t("Hoch"), "high"],
    [t("Sehr hoch"), "xhigh"],
    ["Max", "max"],
  ] as const;

  let model = $state("");
  let effort = $state("");
  let error = $state("");

  // Aktueller Stand aus dem Session-Panel der Mod; Modell kommt als voller Name (claude-opus-5-5[1m]).
  // Effort hat in der Mod keinen Getter, er kommt erst mit dem ersten turn.step; bis dahin zeigt Denken „Standard“.
  async function poll() {
    const i = id;
    if (guest) return;
    const p = await invoke<{ model: string; effort: string | null } | null>("claude_panel", { id: i }).catch(() => null);
    // Tab inzwischen gewechselt: Antwort gehoert zur alten Sitzung.
    if (!p || i !== id) return;
    model = MODELS.find(([, v]) => p.model.includes(v))?.[1] ?? "";
    effort = p.effort ?? "";
  }
  onMount(() => {
    const timer = setInterval(poll, 2000);
    return () => clearInterval(timer);
  });
  $effect(() => {
    void id;
    model = effort = error = "";
    poll();
  });

  const run = (command: string, args = "") =>
    invoke<number>("claude_command", { id, command, args }).then(
      (at) => ((error = ""), at),
      (e) => ((error = String(e)), 0),
    );
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // Die Mod setzt /mcp nur ins leere Eingabefeld und meldet das per filled; dann Enter.
  const mcp = () => typeCommand(id, "mcp").then(
    () => (error = ""),
    (e) => (error = String(e)),
  );

  // Modi mit Startflag (pty.rs mode_flag): nicht per Umschalt+Tab erreichbar = claude damit neu starten, mit --resume.
  const RESTART = ["bypassPermissions", "dontAsk"];
  // Alles erlauben ist nur im Zyklus, wenn claude mit --dangerously-skip-permissions lief; das zeigt sich, sobald die Fusszeile ihn einmal meldet.
  const bypassIn = new SvelteSet<string>();
  $effect(() => {
    if (mode === "bypassPermissions") bypassIn.add(id);
  });

  // Ein Modus laesst sich nur per Umschalt+Tab weiterschalten: so oft, bis die Fusszeile ihn zeigt.
  // Wieder bei start (ab dem zweiten Druck, falls die Fusszeile nachhinkt) = einmal rum, Ziel nicht im Zyklus.
  let cycling = false;
  const cycleTo = async (target: string, start?: string) => {
    for (let i = 0; mode !== target && i < MODES.length; i++) {
      await invoke("pty_write", { id, data: "\x1b[Z" }).catch((e) => (error = String(e)));
      await sleep(250);
      if (i > 0 && start && mode === start) return;
    }
  };
  async function pickMode(target: string) {
    if (cycling) return;
    // Nie gesehen = nicht im Zyklus: gleich neu starten statt erst durchzuschalten.
    if (target === "bypassPermissions" && !bypassIn.has(id) && onrestart) return onrestart(target);
    cycling = true;
    const start = mode;
    await cycleTo(target, start);
    if (mode !== target && onrestart && RESTART.includes(target)) {
      cycling = false;
      return onrestart(target);
    }
    // Nicht im Zyklus und kein Neustart moeglich: nicht still woanders stehen bleiben.
    if (mode !== target) {
      error = t("Modus „{mode}“ ist in dieser Sitzung nicht wählbar", { mode: MODES.find(([, v]) => v === target)?.[0] ?? target });
      if (start) await cycleTo(start);
    }
    cycling = false;
  }
</script>

<!-- Logo kommt aus static/logo.png; eigenes Logo: Datei ersetzen. -->
<!-- Compact h-9 bar, always one line; on narrow widths the view actions on the right drop their labels (tooltip keeps the name). -->
<header data-ui="claude.bar" class="border-border text-ui flex min-h-9 shrink-0 items-center gap-1.5 border-b px-2.5 py-1 max-[560px]:flex-wrap">
  <img src="/logo.png" alt="Claude" title="Claude" class="mr-1 size-4 shrink-0 select-none [image-rendering:pixelated]" draggable="false" />
  {#if !guest}
    <Select
      label={t("Modus")}
      value={mode ?? ""}
      options={MODES}
      onchange={pickMode}
      placeholder="–"
      class={mode === "bypassPermissions" ? "border-destructive/60 text-destructive" : ""}
      title={t("Berechtigungsmodus (Umschalt+Tab im Terminal)")}
      aria-label={t("Berechtigungsmodus")}
    />
    <Select
      label={t("Modell")}
      value={model}
      options={MODELS}
      onchange={(v) => ((model = v), run("model", v))}
      placeholder="–"
      title={t("Modell für diese Sitzung (/model)")}
      aria-label={t("Modell")}
    />
    <Select
      label={t("Denken")}
      value={effort || footerEffort || ""}
      options={EFFORT}
      onchange={(v) => ((effort = v), run("effort", v))}
      placeholder={t("Standard")}
      title={t("Wie gründlich Claude nachdenkt (/effort)")}
      aria-label={t("Denken")}
    />
    <Button variant="outline" size="xs" class="gap-1.5 font-normal" title={t("MCP-Server (/mcp)")} onclick={mcp}
      ><PlugIcon class="size-3" /> <span class="max-[560px]:sr-only">MCP</span></Button
    >
    {#if onskills}
      <Button variant="outline" size="xs" class="gap-1.5 font-normal" title={t("Skills und Plugins dieses Projekts")} onclick={onskills}
        ><SparklesIcon class="size-3" /> <span class="max-[560px]:sr-only">Skills</span></Button
      >
    {/if}
  {/if}
  <div class="ml-auto flex min-w-0 items-center gap-1.5">
    {#if error}<span class="text-destructive min-w-0 truncate" title={error}>{error}</span>{/if}
    {#if share}
      <Button
        variant="quiet"
        size="xs"
        class="gap-1.5 {share.on ? 'text-primary hover:text-primary' : ''}"
        onclick={share.open}
        title={t("Sitzung mit anderen teilen")}
        ><Share2Icon class="size-3.5" /> <span class="max-lg:hidden">{t("Teilen")}</span>{#if share.guests}&nbsp;({share.guests}){/if}</Button
      >
    {/if}
    <Button variant="toggle" size="xs" class="gap-1.5" aria-pressed={side} onclick={ontoggleside} title={t("Aktivität: Sitzung, Workflows und Bilder")}
      ><WorkflowIcon class="size-3.5" /> <span class="max-lg:hidden">{t("Aktivität")}</span></Button
    >
    {#if onnew}
      <Button
        variant="quiet"
        size="xs"
        class="gap-1.5"
        onclick={(e: MouseEvent) => onnew(mac ? e.metaKey : e.ctrlKey)}
        title={`${withKey(t("Neue Claude-Sitzung"), "session.new")} · ${t("{mod}+Klick: gleich im selben Projekt", { mod: mac ? "⌘" : t("Strg") })}`}
        ><PlusIcon class="size-3.5" /> <span class="max-lg:hidden">{t("Sitzung")}</span></Button
      >
    {/if}
    {#if !guest}
      <Button variant="quiet" size="xs" class="gap-1.5" title={t("Claude-Einstellungen")} onclick={onsettings}
        ><SettingsIcon class="size-3.5" /> <span class="max-lg:hidden">{t("Einstellungen")}</span></Button
      >
    {/if}
  </div>
</header>
