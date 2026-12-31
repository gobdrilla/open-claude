<script lang="ts">
  import { Button, ConfirmDialog, Input, SettingRow } from "$lib/atelier-ui";
  import { invoke } from "@tauri-apps/api/core";
  import { open as pickFile } from "@tauri-apps/plugin-dialog";
  import { exts, isOn, rescan, setEnabled } from "$lib/extensions.svelte";
  import { safeMode } from "$lib/safemode";
  import { t } from "$lib/i18n";

  // Settings › Erweiterungen: Sprachen aus einer VS-Code-Extension (src-tauri/src/vsix.rs). Rust laedt und prueft, hier wird nur
  // gezeigt, was uebernommen wuerde; erst "Importieren" schreibt.
  type Preview = {
    token: number;
    name: string;
    version: string;
    publisher: string;
    license: string;
    licenseText: string;
    licenseProblem: "" | "missing" | "unknown";
    languages: string[];
    grammars: number;
    ignored: string[];
  };
  let source = $state("");
  let busy = $state(false);
  let error = $state("");
  let done = $state("");
  let preview = $state<Preview | null>(null);
  /** Danach in eigenem Dialog: die eben importierte, noch ausgeschaltete Erweiterung einschalten? Eigener, weil Esc waehrend des
   *  Imports den ersten schliesst und er dann nicht wieder aufginge. */
  let ask = $state<{ id: string; name: string } | null>(null);

  async function inspect(from: string) {
    error = done = "";
    busy = true;
    try {
      preview = await invoke<Preview>("app_vsix_inspect", { source: from });
    } catch (e) {
      error = String(e);
    } finally {
      busy = false;
    }
  }
  async function choose() {
    const file = await pickFile({ title: t("VSIX-Datei wählen"), filters: [{ name: "VSIX", extensions: ["vsix"] }] });
    if (typeof file === "string") await inspect(file);
  }
  const added = (name: string) => t("„{name}“ importiert. Neue Erweiterungen sind erst aus: oben einschalten.", { name });
  async function install() {
    const p = preview;
    if (!p || busy) return;
    busy = true;
    try {
      const id = await invoke<string | null>("app_vsix_install", { token: p.token });
      if (!id) return;
      await rescan();
      source = "";
      const e = exts.list.find((e) => e.folder === id);
      if (safeMode) done = t("„{name}“ importiert. Im abgesicherten Modus läuft keine Erweiterung.", { name: p.name });
      else if (e && isOn(e)) done = t("„{name}“ importiert und bleibt eingeschaltet.", { name: p.name });
      else if (e && !e.error) ask = { id, name: p.name };
      else done = added(p.name);
    } catch (e) {
      error = String(e);
    } finally {
      preview = null;
      busy = false;
    }
  }
  function answer(on: boolean) {
    if (!ask) return;
    if (on) setEnabled(ask.id, true);
    done = on ? t("„{name}“ importiert und eingeschaltet.", { name: ask.name }) : added(ask.name);
    ask = null;
  }
</script>

<SettingRow label={t("Sprachen aus VS Code (.vsix)")} description={t("ID wie jnoortheen.nix-ide oder Adresse von open-vsx.org. Übernommen werden nur Sprachen; Code der Extension läuft nie.")}>
  <div class="flex w-64 shrink-0 flex-col gap-1.5">
    <Input bind:value={source} density="sm" aria-label={t("Open-VSX-ID oder Adresse")} placeholder="publisher.name" />
    <Button variant="outline" size="sm" disabled={busy || !source.trim()} onclick={() => inspect(source.trim())}>{busy ? t("Lädt …") : t("Von Open VSX laden …")}</Button>
    <Button variant="outline" size="sm" disabled={busy} onclick={choose}>{t("VSIX-Datei wählen …")}</Button>
  </div>
</SettingRow>
{#if error}<p class="text-destructive text-meta wrap-anywhere px-2 py-1.5" role="alert">{error}</p>{/if}
{#if done}<p class="text-success text-meta wrap-anywhere px-2 py-1.5" role="status">{done}</p>{/if}

<ConfirmDialog
  open={!!preview}
  tone="default"
  wide
  title={t("Sprachen importieren?")}
  message={preview ? `${preview.name} ${preview.version}` : ""}
  action={t("Importieren")}
  onconfirm={install}
  oncancel={() => !busy && (preview = null)}
>
  {#if preview}
    <div class="text-meta flex max-h-[55vh] min-w-0 flex-col gap-2 overflow-y-auto">
      <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
        <dt class="text-muted-foreground">{t("Herausgeber")}</dt>
        <dd class="wrap-anywhere">{preview.publisher}</dd>
        <dt class="text-muted-foreground">{t("Lizenz")}</dt>
        <dd class="wrap-anywhere">{preview.license || t("keine Angabe")}</dd>
        <dt class="text-muted-foreground">{t("Übernommen")}</dt>
        <dd class="wrap-anywhere whitespace-pre-line">{preview.languages.join("\n")}{"\n"}{t("Grammatiken: {n}", { n: preview.grammars })}</dd>
        <dt class="text-muted-foreground">{t("Ignoriert")}</dt>
        <dd class="wrap-anywhere">{preview.ignored.join(", ") || t("nichts")}</dd>
      </dl>
      {#if preview.licenseProblem}
        <p class="border-warning/30 bg-warning/10 text-warning rounded-lg border px-2 py-1.5">
          {preview.licenseProblem === "missing"
            ? t("Keine Lizenz gefunden. Ohne Lizenz hast du kein Nutzungsrecht.")
            : t("Keine bekannte freie Lizenz, möglicherweise proprietär. Manche Extensions dürfen nur in Microsoft-Produkten genutzt werden. Lies den Lizenztext.")}
        </p>
      {/if}
      {#if preview.licenseText}
        <pre class="border-border/60 bg-muted/40 max-h-40 shrink-0 overflow-auto rounded-lg border p-2 whitespace-pre-wrap">{preview.licenseText}</pre>
      {/if}
    </div>
  {/if}
</ConfirmDialog>
<ConfirmDialog
  open={!!ask}
  tone="default"
  title={t("„{name}“ jetzt einschalten?", { name: ask?.name ?? "" })}
  action={t("Einschalten")}
  cancel={t("Später")}
  onconfirm={() => answer(true)}
  oncancel={() => answer(false)}
/>
