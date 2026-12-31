<script lang="ts">
  // Strg+P: Datei des Projekts per Fuzzy-Suche oeffnen. Die Liste kommt bei jedem Oeffnen frisch (git ls-files, ohne Git alle Dateien).
  // Praefix "@": Symbole der aktiven Datei (Strg+Umschalt+O), "#": Symbole im Projekt (Strg+T), beides von den Erweiterungen (ctx.editor.registerSymbols).
  // ":": go to line in the active file (Strg+G). ">": Befehle der Erweiterungen (Strg+Umschalt+P).
  import { Command, fileIcon } from "$lib/atelier-ui";
  import { fuzzy } from "$lib/fuzzy";
  import { fs } from "$lib/files";
  import { editor, open as openFile } from "$lib/editor.svelte";
  import { gotoLabel, parseGoto } from "$lib/gotoline.logic";
  import { hasSymbols, pluginDocumentSymbols, pluginWorkspaceSymbols, type SymHit } from "$lib/plugins/editorapi";
  import { commandList, runCommand, type PaletteCommand } from "$lib/plugins/host.svelte";
  import { t } from "$lib/i18n";

  let { repo, open = $bindable(false), initial = "" }: { repo: string; open: boolean; initial?: string } = $props();

  let files = $state<string[]>([]);
  let query = $state("");
  let selected = $state("");
  let syms = $state<SymHit[]>([]);
  const mode = $derived(query[0] === "@" || query[0] === "#" || query[0] === ":" || query[0] === ">" ? query[0] : "");
  const active = $derived(editor(repo).active);
  const target = $derived(mode === ":" && active ? parseGoto(query) : null);

  $effect(() => {
    // Sonst oeffnete die Liste beim naechsten Mal bei der alten Auswahl statt oben.
    if (!open) return void (selected = "");
    query = initial;
    fs.files(repo).then(
      (f) => (files = f),
      (e) => (editor(repo).error = String(e)),
    );
  });

  // "@": einmal laden, gefiltert wird hier.
  $effect(() => {
    syms = [];
    const path = editor(repo).active;
    if (!open || mode !== "@" || !path) return;
    let live = true;
    pluginDocumentSymbols(repo, path).then(
      (hits) => live && (syms = hits),
      (e) => (editor(repo).error = String(e)),
    );
    return () => void (live = false);
  });

  // "#": die Quelle filtert, darum entprellt bei jeder Eingabe fragen.
  $effect(() => {
    if (!open || mode !== "#") return;
    // Im Timeout liest Svelte nicht mehr mit: eine Quelle, die erst danach startet, soll neu fragen.
    void hasSymbols();
    const q = query.slice(1).trim();
    let live = true;
    const t = setTimeout(() => pluginWorkspaceSymbols(repo, q).then((hits) => live && (syms = hits)), 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  });

  const symHits = $derived.by(() => {
    if (mode !== "@") return mode === "#" ? syms.slice(0, 50) : [];
    const q = query.slice(1).trim();
    return syms
      .flatMap((s) => {
        const m = fuzzy(s.name, q);
        return m ? [{ s, score: m.score }] : [];
      })
      .sort((a, b) => b.score - a.score || a.s.line - b.s.line)
      .slice(0, 50)
      .map((h) => h.s);
  });

  const cmdHits = $derived.by(() => {
    if (mode !== ">") return [];
    const q = query.slice(1).trim();
    return commandList()
      .flatMap((c) => {
        const m = fuzzy(`${c.title} ${c.plugin}`, q);
        return m ? [{ c, score: m.score }] : [];
      })
      .sort((a, b) => b.score - a.score)
      .map((h) => h.c);
  });

  // ponytail: jede Eingabe sucht linear ueber alle Dateien; bei sehr grossen Repos entprellen oder in Rust suchen.
  const hits = $derived.by(() => {
    const q = query.trim();
    if (mode) return [];
    if (!q) return files.slice(0, 50);
    return files
      .flatMap((path) => {
        const m = fuzzy(path, q);
        return m ? [{ path, score: m.score }] : [];
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 50)
      .map((h) => h.path);
  });

  function pick(path: string) {
    open = false;
    openFile(repo, path);
  }

  // open() clamps to the document and records the jump for Back. preview: a jump inside the open file keeps its tab
  // kind, as in VS Code.
  function pickLine(t: { line: number; col?: number }) {
    open = false;
    if (active) openFile(repo, active, t.line, t.col, true);
  }

  function pickCmd(c: PaletteCommand) {
    open = false;
    void runCommand(c.pluginId, c.id);
  }

  function pickSym(s: SymHit) {
    open = false;
    openFile(repo, s.path, s.line, s.col, s.path === active);
  }
</script>

<!-- Breiter als der Dialog sonst: ein Befehl und seine Kategorie passen nebeneinander. -->
<Command.Dialog class="sm:max-w-md" bind:open bind:value={selected} shouldFilter={false} title={t("Datei öffnen")} description={t("Datei im Projekt suchen")}>
  <Command.Input bind:value={query} placeholder={t("Datei suchen (> Befehl, @ Symbol, # im Projekt, : Zeile)")} />
  <Command.List>
    <Command.Empty>
      {mode === ">"
        ? t("Keine Befehle (Erweiterung eingeschaltet?)")
        : mode === ":"
        ? active
          ? t("Zeilennummer eingeben, z. B. :42 oder :42:7")
          : t("Keine Datei geöffnet.")
        : mode
          ? hasSymbols()
            ? t("Keine Symbole gefunden (Language-Server aktiv?).")
            : t("Keine Erweiterung liefert Symbole (Einstellungen › Erweiterungen).")
          : t("Keine Datei gefunden.")}
    </Command.Empty>
    {#if target}
      <Command.Item value="goto" onSelect={() => pickLine(target)}>
        <span class="truncate">{gotoLabel(target)}</span>
        <span class="text-muted-foreground min-w-0 flex-1 truncate text-ui">{active}</span>
      </Command.Item>
    {/if}
    {#each cmdHits as c (c.pluginId + "." + c.id)}
      <Command.Item value={`cmd:${c.pluginId}.${c.id}`} onSelect={() => pickCmd(c)}>
        <span class="min-w-0 truncate">{c.title}</span>
        <span class="text-muted-foreground max-w-2/5 shrink-0 truncate text-ui">{c.plugin}</span>
      </Command.Item>
    {/each}
    {#each symHits as s, i (i)}
      <Command.Item value={`${i}:${s.path}:${s.line}:${s.name}`} onSelect={() => pickSym(s)}>
        <span class="truncate">{s.name}</span>
        <span class="text-muted-foreground min-w-0 flex-1 truncate text-ui">
          {[s.container, mode === "#" ? s.path : ""].filter(Boolean).join(" · ")}
        </span>
        <span class="text-muted-foreground text-ui tabular-nums">{s.line}</span>
      </Command.Item>
    {/each}
    {#each hits as path (path)}
      {@const cut = path.lastIndexOf("/") + 1}
      {@const ic = fileIcon(path)}
      <Command.Item value={path} onSelect={() => pick(path)}>
        <ic.icon class="size-3.5 {ic.tint}" />
        <span class="truncate">{path.slice(cut)}</span>
        <span class="text-muted-foreground min-w-0 flex-1 truncate text-ui">{path.slice(0, cut)}</span>
      </Command.Item>
    {/each}
  </Command.List>
</Command.Dialog>
