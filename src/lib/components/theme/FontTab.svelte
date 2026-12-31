<script lang="ts">
  import { IconButton, Input, Slider } from "$lib/atelier-ui";
  import RotateCcwIcon from "@lucide/svelte/icons/rotate-ccw";
  import { t } from "$lib/i18n";
  import { RANGES, fontName, type Typography } from "$lib/themes";
  import { current, editTheme } from "$lib/themes.svelte";

  // Fonts and spacing of the active theme. A value without own setting keeps the app's (the slider then shows the
  // editor's default).
  const th = $derived(current());

  const FONTS = [
    ["uiFont", t("Schrift der Oberfläche")],
    ["codeFont", t("Schrift für Code")],
  ] as const;
  const NUMBERS = [
    ["codeSize", t("Code-Größe"), 1, 13, (v: number) => `${v} px`, t("Editor, Diff und Terminal.")],
    ["lineHeight", t("Zeilenhöhe"), 0.05, 1.6, (v: number) => v.toFixed(2), t("Editor, Diff und Terminal.")],
    ["radius", t("Ecken"), 1, 8, (v: number) => `${v} px`, ""],
    ["density", t("Abstände"), 0.05, 1, (v: number) => `${Math.round(v * 100)} %`, t("Abstände und Größen der Bedienelemente.")],
  ] as const;

  const set = <K extends keyof Typography>(k: K, v: Typography[K]) =>
    editTheme((x) => {
      if (v === undefined) delete x[k];
      else Object.assign(x, { [k]: v });
    });

  // What is typed, until it differs from the stored value by more than spaces (undo) or another theme is shown.
  let draft = $state<{ id?: string; uiFont?: string; codeFont?: string }>({});
  const shown = (k: "uiFont" | "codeFont") => {
    const d = draft.id === th.id ? draft[k] : undefined;
    return d !== undefined && (fontName(d) === th[k] || (!!d.trim() && !fontName(d))) ? d : (th[k] ?? "");
  };
  function type(k: "uiFont" | "codeFont", v: string) {
    const name = fontName(v);
    if ((name || !v.trim()) && name !== th[k]) set(k, name);
    // After set(): the first change of a built-in theme switches to its copy.
    const { id } = current();
    draft = { ...(draft.id === id ? draft : {}), id, [k]: v };
  }

  const ctx = document.createElement("canvas").getContext("2d")!;
  const width = (font: string) => ((ctx.font = `32px ${font}`), ctx.measureText("mmmmwwwwiiiillll10OQ@").width);
  // An unknown name falls through to the generic family behind it; document.fonts.check() says yes to anything.
  const installed = (name: string) => ["monospace", "serif"].some((g) => width(`"${name}", ${g}`) !== width(g));
  function hint(v: string) {
    if (!v.trim()) return "";
    const name = fontName(v);
    if (!name) return t("Nur Buchstaben, Ziffern, Leerzeichen, Punkt, _ und -.");
    return installed(name) ? "" : t("Nicht installiert: Es gilt die Standardschrift.");
  }
</script>

{#snippet reset(k: keyof Typography, name: string)}
  <IconButton size="sm" label={t("{name} zurücksetzen", { name })} class={th[k] === undefined ? "invisible" : ""} onclick={() => ((draft = {}), set(k, undefined))}><RotateCcwIcon class="size-3" /></IconButton>
{/snippet}

<div class="flex flex-col gap-3 p-3">
  <p class="text-muted-foreground text-meta">{t("Gilt für Hell und Dunkel.")}</p>
  {#each FONTS as [k, name] (k)}
    {@const v = shown(k)}
    {@const note = hint(v)}
    <div class="flex flex-col gap-1">
      <div class="flex min-h-6 items-center gap-2"><span class="flex-1">{name}</span>{@render reset(k, name)}</div>
      <Input density="sm" maxlength={64} aria-label={name} placeholder={t("Name einer installierten Schrift")} value={v} oninput={(e) => type(k, e.currentTarget.value)} />
      {#if note}<p class="text-warning text-meta" role="status">{note}</p>{/if}
    </div>
  {/each}
  {#each NUMBERS as [k, name, step, standard, format, about] (k)}
    {@const v = th[k]}
    <div class="flex flex-col gap-1">
      <div class="flex min-h-6 items-center gap-2">
        <span class="flex-1">{name}</span>
        <span class="text-muted-foreground text-meta tabular-nums">{v === undefined ? t("Standard") : format(v)}</span>
        {@render reset(k, name)}
      </div>
      <Slider class="w-full" min={RANGES[k][0]} max={RANGES[k][1]} {step} value={v ?? standard} aria-label={name} oninput={(e) => set(k, +e.currentTarget.value)} />
      {#if about}<p class="text-muted-foreground text-meta">{about}</p>{/if}
    </div>
  {/each}
</div>
