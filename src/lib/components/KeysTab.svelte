<script lang="ts">
  // Einstellungen > Tastatur: wirksame Belegung und die keybindings.json selbst.
  import { invoke } from "@tauri-apps/api/core";
  import { tick } from "svelte";
  import { Badge, Button, ConfirmBar, Input, SettingsSection, Textarea } from "$lib/atelier-ui";
  import { Asker } from "$lib/confirm.svelte";
  import { COMMANDS, commandName, conflicts, fixedInCode, keyName, parseKeys, shadowed } from "$lib/keys.logic";
  import { keys, loadKeys } from "$lib/keys.svelte";
  import { t } from "$lib/i18n";

  const EXAMPLE = `[
  { "key": "Mod+Shift+U", "command": "git.push" },
  { "key": "Mod+Shift+P", "command": "-git.push" },
  { "key": "Alt+J", "command": "plugin:jira/open" }
]`;
  const SOURCES = { user: t("Eigene"), app: "App", plugin: t("Erweiterung") };

  const mac = keys.map.mac;
  const lf = (s: string) => s.replace(/\r\n/g, "\n");
  const label = (id: string) => keys.plugins.commands.find((c) => c.id === id)?.title ?? commandName(id);
  const show = (key: string) => keyName(key, mac);

  const rows = $derived.by(() => {
    const clashes = conflicts(keys.map);
    const hidden = shadowed(keys.map, keys.rules, keys.plugins.bindings);
    return [...COMMANDS.map((c) => c.id), ...keys.plugins.commands.map((c) => c.id)].map((id) => {
      const own = keys.map.bindings.filter((b) => b.command === id);
      const sources = new Set(own.map((b) => b.source));
      if (keys.rules.some((r) => r.command === id && r.remove)) sources.add("user");
      if (id.startsWith("plugin:")) sources.add("plugin");
      else if (!sources.size) sources.add("app");
      const notes = [
        ...clashes.filter((c) => c.commands.includes(id)).map((c) =>
          t("{key}: auch belegt von {names}", { key: show(c.key), names: c.commands.filter((x) => x !== id).map(label).join(", ") }),
        ),
        ...hidden.filter((h) => h.command === id).map((h) => t("{key}: verdeckt durch {names}", { key: show(h.key), names: label(h.by) })),
      ];
      for (const b of own.filter((b) => b.source === "user")) {
        if (b.contexts.some((c) => c === "editor" || c === "code") && fixedInCode(b.key, mac))
          notes.push(t("{key}: im Code-Editor schon fest belegt (CodeMirror, lsp)", { key: show(b.key) }));
        // Global und "Zurueck" greifen auch, wenn das Terminal den Fokus hat.
        if ((b.contexts.includes("global") || id === "view.back") && b.key.startsWith("Ctrl+"))
          notes.push(t("{key}: wird dem Terminal weggenommen", { key: show(b.key) }));
      }
      return { id, name: label(id), keys: [...new Set(own.map((b) => show(b.key)))], source: [...sources].map((s) => SOURCES[s]).join(", "), notes };
    });
  });
  let query = $state("");
  const found = $derived(
    rows.filter((r) => [r.name, r.id, r.source, ...r.keys].join(" ").toLowerCase().includes(query.trim().toLowerCase())),
  );

  const text = $derived(keys.draft ?? lf(keys.text));
  const dirty = $derived(keys.draft !== null);
  const changed = $derived(dirty && keys.base !== keys.text);
  // Waehrend des Tippens die Fehler des Entwurfs, sonst die der Datei (auch Lesefehler).
  const errors = $derived.by(() => {
    const list = dirty ? parseKeys(text, mac).errors : keys.errors;
    const unknown = (dirty ? parseKeys(text, mac).rules : keys.rules).filter(
      (r) => r.command.startsWith("plugin:") && !keys.plugins.commands.some((c) => c.id === r.command),
    );
    return [...list, ...unknown.map((r) => t("Keine laufende Erweiterung hat den Befehl „{command}“", { command: r.command }))];
  });

  function edit(value: string) {
    if (keys.draft === null) keys.base = keys.text;
    keys.draft = value === lf(keys.base) ? null : value;
  }

  const asker = new Asker();
  let error = $state("");
  let busy = false;

  async function write(expected: string) {
    const draft = keys.draft!;
    // Zeilenenden der Datei behalten (die Textarea kennt nur LF).
    const text = expected.includes("\r\n") ? draft.replace(/\n/g, "\r\n") : draft;
    await invoke("keys_write", { text, expected });
    keys.base = text; // inzwischen Weitergetipptes beruht jetzt darauf
    if (keys.draft === draft) keys.draft = null;
  }

  async function save() {
    if (!dirty || busy) return;
    busy = true;
    error = "";
    const base = keys.base;
    try {
      await write(base);
    } catch (e) {
      await loadKeys();
      if (keys.text === base) error = String(e);
      else if (
        await asker.ask(t("Die Datei wurde inzwischen auf der Platte geändert. Mit deinem Text überschreiben?"), t("Überschreiben"), t("Datei geändert"))
      )
        await write(keys.text).catch((e) => (error = String(e)));
    }
    await loadKeys();
    busy = false;
    await reveal();
  }

  async function reload() {
    if (dirty && !(await asker.ask(t("Deine ungespeicherten Änderungen gehen dabei verloren."), t("Verwerfen"), t("Neu laden?")))) return;
    keys.draft = null;
    error = "";
    await loadKeys();
    await reveal();
  }

  // Fehlerliste und Knoepfe liegen unter dem Textfeld, oft unterhalb des sichtbaren Bereichs.
  let actions = $state<HTMLElement>();
  async function reveal() {
    await tick();
    actions?.scrollIntoView({ block: "nearest" });
  }

  function onkeydown(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void save();
    }
  }
</script>

<SettingsSection title={t("Befehle")}>
  <div class="p-2">
    <Input bind:value={query} density="sm" aria-label={t("Befehle suchen")} placeholder={t("Befehl oder Taste suchen")} />
  </div>
  <div class="@container max-h-64 overflow-y-auto" role="list" aria-label={t("Tastenbelegung")}>
    {#each found as r (r.id)}
      <!-- Ab hier passt alles nebeneinander: die Badges brechen dann in sich um, nicht die Quelle unter die Zeile. -->
      <div class="border-border flex flex-wrap items-start gap-x-3 gap-y-1 border-t px-3 py-1.5 text-ui @sm:flex-nowrap" role="listitem">
        <div class="min-w-32 flex-1">
          <p>{r.name}</p>
          <p class="text-muted-foreground truncate font-mono text-meta">{r.id}</p>
          {#each new Set(r.notes) as n (n)}<p class="text-warning text-meta">{n}</p>{/each}
        </div>
        <div class="flex max-w-56 flex-wrap justify-end gap-1">
          {#each r.keys as k, i (i)}<Badge variant="secondary" class="font-mono">{k}</Badge>{:else}<span class="text-muted-foreground">—</span>{/each}
        </div>
        <span class="text-muted-foreground w-24 shrink-0 text-meta">{r.source}</span>
      </div>
    {:else}
      <p class="text-muted-foreground px-3 py-2 text-ui">{t("Nichts gefunden.")}</p>
    {/each}
  </div>
</SettingsSection>

<SettingsSection title="keybindings.json">
  <div class="flex flex-col gap-2 p-3">
    <Textarea
      value={text}
      oninput={(e) => edit(e.currentTarget.value)}
      {onkeydown}
      density="xs"
      class="max-h-64 min-h-32 font-mono"
      aria-label="keybindings.json"
      placeholder="[]"
    />
    {#if changed}<p class="text-warning text-meta" role="status">{t("Die Datei wurde auf der Platte geändert.")}</p>{/if}
    {#if error}<p class="text-destructive text-meta" role="alert">{error}</p>{/if}
    {#if errors.length}
      <ul class="text-destructive text-meta">
        {#each errors as x, i (i)}<li>{x}</li>{/each}
      </ul>
    {/if}
    <ConfirmBar {asker} />
    <div bind:this={actions} class="flex flex-wrap items-center gap-2">
      {#if dirty}<span class="text-muted-foreground text-meta">{t("Nicht gespeichert")}</span>{/if}
      <span class="flex-1"></span>
      <Button variant="outline" size="sm" onclick={reload}>{t("Neu laden")}</Button>
      <Button size="sm" disabled={!dirty} onclick={save}>{t("Speichern")}</Button>
    </div>
    <p class="text-muted-foreground text-meta">
      {t("Eine Liste aus key und command. Mod ist Cmd auf dem Mac, sonst Strg; „-befehl“ entfernt eine Belegung, ohne key alle. Beispiel:")}
    </p>
    <pre class="bg-muted/50 overflow-x-auto rounded-md p-2 font-mono text-meta select-text">{EXAMPLE}</pre>
  </div>
</SettingsSection>
