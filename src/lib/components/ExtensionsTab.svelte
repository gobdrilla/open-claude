<script lang="ts">
  import { Button, ConfirmDialog, Input, RefreshButton, SettingRow, SettingsSection, Switch } from "$lib/atelier-ui";
  import { invoke } from "@tauri-apps/api/core";
  import { open as pickFolder } from "@tauri-apps/plugin-dialog";
  import { linkerProblems, resolve, type Manifest } from "$lib/extensions.logic";
  import { checkUpdates, exts, ignoreRecs, installGit, installPlugin, isOn, pendingRecs, removePlugin, rescan, setEnabled, updatePlugin, type Entry, type Rec } from "$lib/extensions.svelte";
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
  const short = (sha: string) => sha.slice(0, 7);
  // Eine lange URL bricht nicht um und schoebe die Knoepfe weg: nur das Ende zeigen.
  const tail = (url: string) => (url.length > 60 ? `…${url.slice(-59)}` : url);
  const info = (e: Entry) => {
    const pin = e.folder ? exts.pins[e.folder] : undefined;
    if (pin) return t("Git · {url} @ {sha}", { url: tail(pin.url), sha: short(pin.sha) });
    return e.source === "user" || e.source === "plugin" ? t("Eigene Erweiterung · {dir}", { dir: e.removable === false ? e.dir! : base(e.dir!) }) : e.manifest?.description;
  };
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
  // Aus Git installieren: Rust klont und fragt nativ; waehrenddessen sind die Knoepfe gesperrt.
  let gitUrl = $state("");
  let gitRef = $state("");
  let busy = $state(false);
  let checkMsg = $state("");
  async function viaGit(url: string, ref: string, sha = "", manual = false) {
    error = "";
    busy = true;
    try {
      // Nur die Eingabe leeren, die gerade benutzt wurde, nicht bei einer Empfehlung.
      if ((await installGit(url, ref, sha)) && manual) gitUrl = gitRef = "";
    } catch (e) {
      error = String(e);
    } finally {
      busy = false;
    }
  }
  async function update(id: string) {
    error = "";
    busy = true;
    try {
      await updatePlugin(id);
    } catch (e) {
      error = String(e);
    } finally {
      busy = false;
    }
  }
  async function search() {
    checkMsg = "";
    const err = await checkUpdates(true);
    checkMsg = err || (Object.keys(exts.updates).length ? t("Updates verfügbar") : t("Alles aktuell"));
  }
  const recLabel = (r: Rec) => (r.sha ? `${tail(r.url)} @ ${short(r.sha)}` : tail(r.url));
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
          {#if e.folder && exts.updates[e.folder]}
            <Button variant="outline" size="sm" disabled={busy} onclick={() => update(e.folder!)}>{t("Jetzt aktualisieren")}</Button>
          {/if}
          {#if e.source === "plugin" && e.removable}
            <Button variant="outline" size="sm" onclick={() => (removing = e)}>{t("Entfernen")}</Button>
          {/if}
          <Switch label={t("{name} einschalten", { name: label(e) })} on={isOn(e)} disabled={!!e.error} onclick={() => setEnabled(e.manifest!.id, !isOn(e))} />
        </div>
      </SettingRow>
      {#if e.folder && exts.updates[e.folder] && exts.pins[e.folder]}
        <p class="text-muted-foreground text-meta -mt-1.5 px-2 pb-1.5">
          {t("Update verfügbar: {old} → {new}", { old: short(exts.pins[e.folder].sha), new: short(exts.updates[e.folder]) })}
        </p>
      {/if}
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

{#if pendingRecs().length}
  <SettingsSection title={t("Empfohlen von diesem Projekt")}>
    {#each pendingRecs() as r (`${r.url}\n${r.ref}\n${r.sha}`)}
      <SettingRow label={recLabel(r)} description={r.ref ? t("Ref {ref}", { ref: r.ref }) : undefined}>
        <Button variant="outline" size="sm" disabled={busy} onclick={() => viaGit(r.url, r.ref, r.sha)}>{t("Installieren …")}</Button>
      </SettingRow>
    {/each}
    {#if !exts.recs.ignored}
      <SettingRow label={t("Hinweis ausblenden")} description={t("Merkt sich diese Liste für das Projekt. Installiert wird nichts.")}>
        <Button variant="outline" size="sm" onclick={ignoreRecs}>{t("Ignorieren")}</Button>
      </SettingRow>
    {/if}
  </SettingsSection>
{/if}

<SettingsSection title={t("Eigene Erweiterungen")}>
  <SettingRow label={t("Aus Ordner installieren")} description={t("Ordner mit manifest.json, bei Erweiterungen mit Code samt gebautem Modul. Neue sind erst aus.")}>
    <Button variant="outline" size="sm" onclick={install}>{t("Ordner wählen …")}</Button>
  </SettingRow>
  <SettingRow label={t("Aus Git installieren")} description={t("https://, ssh:// oder git@host:pfad, optional Branch, Tag oder SHA. Installiert wird genau der angezeigte Commit.")}>
    <div class="flex w-64 shrink-0 flex-col gap-1.5">
      <Input bind:value={gitUrl} density="sm" aria-label={t("Git-Adresse")} placeholder="https://github.com/…" />
      <Input bind:value={gitRef} density="sm" aria-label={t("Ref")} placeholder={t("Ref (optional)")} />
      <Button variant="outline" size="sm" disabled={busy || !gitUrl.trim()} onclick={() => viaGit(gitUrl, gitRef, "", true)}>{busy ? t("Lädt …") : t("Installieren …")}</Button>
    </div>
  </SettingRow>
  <SettingRow label={t("Nach Updates suchen")} description={checkMsg || t("Prüft die Git-Quellen auf neue Commits. Installiert wird nie von selbst.")}>
    <Button variant="outline" size="sm" disabled={exts.checking || !Object.keys(exts.pins).length} onclick={search}>{exts.checking ? t("Suche …") : t("Nach Updates suchen")}</Button>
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
