<script lang="ts">
  import { Button, ConfirmDialog, RefreshButton, SettingRow, SettingsSection, Switch } from "$lib/atelier-ui";
  import { invoke } from "@tauri-apps/api/core";
  import { open as pickFolder } from "@tauri-apps/plugin-dialog";
  import { linkerProblems, resolve, type Manifest } from "$lib/extensions.logic";
  import { exts, installPlugin, isOn, removePlugin, rescan, setEnabled, type Entry } from "$lib/extensions.svelte";
  import { plugins } from "$lib/plugins/host.svelte";
  import ExtensionSettingRows from "./ExtensionSettingRows.svelte";
  import { t } from "$lib/i18n";

  // Settings › Erweiterungen. Rescans on open (a manifest only changes while someone develops it), no file watcher.
  rescan();

  let error = $state("");
  /** Installiertes Plugin, das gerade zum Entfernen bestaetigt wird. */
  let removing = $state<Entry | null>(null);
  const base = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
  const label = (e: Entry) => (e.manifest ? `${e.manifest.name} ${e.manifest.version}` : base(e.dir ?? e.key));
  const info = (e: Entry) =>
    e.source === "user" || e.source === "plugin" ? t("Eigene Erweiterung · {dir}", { dir: e.removable === false ? e.dir! : base(e.dir!) }) : e.manifest?.description;
  /** Fehler beim Laden oder Aktivieren, sonst Warnungen des Manifests. */
  const problem = (e: Entry) => e.error ?? (e.manifest && plugins.status[e.manifest.id]?.phase === "error" ? plugins.status[e.manifest.id].error : undefined);
  // Link patterns broken by their manifest defaults (own settings are checked while editing).
  const problems = (m: Manifest) => linkerProblems(m, resolve(m.contributes.settings, exts.settings[m.id] ?? {}, {}));
  // Once per section instead of under every row; names the settings only when not all of them are per project.
  function repoHint(m: Manifest) {
    const s = m.contributes.settings;
    const r = s.filter((d) => d.scope === "repo");
    if (!r.length) return "";
    return r.length === s.length
      ? t("Alle Werte pro Projekt überschreibbar: Git-Ansicht › ⋯ › Erweiterungen für dieses Projekt …")
      : t("{names} pro Projekt überschreibbar: Git-Ansicht › ⋯ › Erweiterungen für dieses Projekt …", { names: r.map((d) => d.title).join(", ") });
  }
  async function install() {
    error = "";
    try {
      const dir = await pickFolder({ directory: true, title: t("Ordner der Erweiterung wählen") });
      if (typeof dir === "string") await installPlugin(dir);
    } catch (e) {
      error = String(e);
    }
  }
  async function remove() {
    const e = removing;
    removing = null;
    if (!e?.folder) return;
    error = "";
    try {
      await removePlugin(e.folder);
    } catch (err) {
      error = String(err);
    }
  }
  async function openDir() {
    error = "";
    try {
      await invoke("reveal", { path: await invoke<string>("ext_dir") });
    } catch (e) {
      error = String(e);
    }
  }
</script>

<SettingsSection title={t("Installiert")}>
  {#each exts.list as e (e.key)}
    <div>
      <SettingRow label={label(e)} description={info(e)}>
        <div class="flex items-center gap-3">
          {#if e.source === "plugin" && e.removable}
            <Button variant="outline" size="sm" onclick={() => (removing = e)}>{t("Entfernen")}</Button>
          {/if}
          <Switch label={t("{name} einschalten", { name: label(e) })} on={isOn(e)} disabled={!!e.error} onclick={() => setEnabled(e.manifest!.id, !isOn(e))} />
        </div>
      </SettingRow>
      {#if problem(e) || e.warnings.length}
        <p class="{problem(e) ? 'text-destructive' : 'text-muted-foreground'} text-meta -mt-1.5 px-2 pb-1.5">{problem(e) ?? e.warnings.join(" · ")}</p>
      {/if}
    </div>
  {/each}
</SettingsSection>

{#each exts.list.filter((e) => isOn(e) && e.manifest!.contributes.settings.length) as e (e.key)}
  {@const m = e.manifest!}
  <SettingsSection title={m.name}>
    <ExtensionSettingRows ext={m} />
    {#if repoHint(m)}<p class="text-muted-foreground text-meta px-2 py-1.5">{repoHint(m)}</p>{/if}
    {#each problems(m) as p (p)}<p class="text-destructive text-meta px-2 py-1.5">{p}</p>{/each}
  </SettingsSection>
{/each}

<SettingsSection title={t("Eigene Erweiterungen")}>
  <SettingRow label={t("Aus Ordner installieren")} description={t("Ordner mit manifest.json, bei Erweiterungen mit Code samt gebautem Modul. Neue sind erst aus.")}>
    <Button variant="outline" size="sm" onclick={install}>{t("Ordner wählen …")}</Button>
  </SettingRow>
  <SettingRow label={t("Erweiterungsordner")} description={t("Je Erweiterung ein Ordner mit manifest.json. Neue sind erst aus und lassen sich oben einschalten.")}>
    <div class="flex items-center gap-2">
      <RefreshButton loading={exts.scanning} onclick={rescan} />
      <Button variant="outline" size="sm" onclick={openDir}>{t("Ordner öffnen")}</Button>
    </div>
  </SettingRow>
  {#if error}<p class="text-destructive text-meta px-2 py-1.5">{error}</p>{/if}
</SettingsSection>

<ConfirmDialog
  open={!!removing}
  title={t("Erweiterung entfernen?")}
  message={t("„{name}“ wird samt ihren Daten gelöscht.", { name: removing ? label(removing) : "" })}
  action={t("Entfernen")}
  onconfirm={remove}
  oncancel={() => (removing = null)}
/>
