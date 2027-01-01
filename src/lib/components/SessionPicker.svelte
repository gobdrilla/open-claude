<script lang="ts">
  // Projektwahl fuer eine neue Sitzung (Knopf "+ Sitzung", Kuerzel session.new): Enter = weitere im jetzigen Projekt.
  import { untrack } from "svelte";
  import LayersIcon from "@lucide/svelte/icons/layers";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import { Command } from "$lib/atelier-ui";
  import { fuzzy } from "$lib/fuzzy";
  import { t } from "$lib/i18n";
  import { currentTarget, launch, launchFree, launchGroup, launchSame } from "$lib/nav.svelte";
  import { bestMatch, listGroups, members, split } from "$lib/projectlist.logic";
  import { projects } from "$lib/projects.svelte";
  import { sessions } from "$lib/sessions.svelte";

  let { open = $bindable() }: { open: boolean } = $props();

  let query = $state("");
  let selected = $state("");
  // Stand beim Oeffnen: die Auswahl darf sich unter der Hand nicht aendern.
  let current = $state.raw<ReturnType<typeof currentTarget>>({});
  let before: HTMLElement | null = null;
  let picked: (() => unknown) | null = null;

  // Nur auf open hoeren: was hier gelesen wird, darf den Effekt nicht erneut ausloesen.
  $effect.pre(() => {
    if (open) untrack(prepare);
  });

  function prepare() {
    before = document.activeElement as HTMLElement | null;
    picked = null;
    query = selected = "";
    current = currentTarget();
    // Ohne Projekt ist das erste Projekt der Liste vorgewaehlt, nicht die erste Gruppe darueber.
    if (!current.group && !current.repo) selected = rows.find((r) => !r.group)?.key ?? "";
  }

  const q = $derived(query.trim());
  const rows = $derived.by(() => {
    if (!open) return [];
    const { group: cg, repo: cr } = current;
    const group = (g: (typeof projects.repoGroups)[number]) => ({
      key: `group:${g.name}`,
      name: g.name,
      marks: [] as number[],
      dir: members(g.paths, projects.repos)
        .map((m) => (m.missing ? t("{name} (nicht gefunden)", { name: m.name }) : m.name))
        .join(" · "),
      group: true,
      run: () => launchGroup(g, true),
    });
    const project = (repo: (typeof projects.repos)[number], marks: number[] = []) => {
      const [dir, name] = split(repo.rel);
      return { key: repo.path, name, marks, dir, group: false, run: () => launch(repo, true) };
    };
    const groups = (q ? projects.repoGroups.filter((g) => fuzzy(g.name, q)) : projects.repoGroups).map(group);
    const repos = listGroups(projects.repos, q, { pins: projects.pins, extra: projects.extra, running: sessions.running })
      .flatMap((g) => g.items)
      .map((h) => project(h.repo, h.marks));
    let all = [...groups, ...repos];
    // Ohne Suche steht das jetzige Projekt oben; Gruppen folgen wie in der Startliste vor den Projekten.
    if (!q && (cg || cr)) {
      const top = cg ? group(cg) : project(cr!);
      all = [top, ...all.filter((r) => r.key !== top.key)];
    }
    const free = t("Claude ohne Projekt");
    if (!cg && !cr && fuzzy(free, q)) all.push({ key: "free", name: free, marks: [], dir: "", group: false, run: () => launchFree(true) });
    return all;
  });

  // Nach der Vorwahl der Liste (erste Zeile, per afterTick) den passenden Namen markieren. Nur die Suche loest aus.
  $effect(() => {
    if (!q) return;
    const key = untrack(() => bestMatch(rows, q));
    const timer = setTimeout(() => (selected = key ?? ""));
    return () => clearTimeout(timer);
  });

  function pick(run: () => unknown) {
    picked = run;
    open = false;
  }

  // Erst den alten Fokus zurueck, dann starten: das neue Terminal nimmt ihn sich danach und behaelt ihn.
  function closed(e: Event) {
    e.preventDefault();
    before?.focus();
    // Erst nach dem Aufraeumen des Dialogs: mitten darin Ansichten abzubauen wirft (nav.editRepo ist schon null).
    if (picked) setTimeout(picked);
    picked = null;
  }
</script>

<Command.Dialog
  class="sm:max-w-md"
  bind:open
  bind:value={selected}
  shouldFilter={false}
  loop
  onCloseAutoFocus={closed}
  title={t("Neue Claude-Sitzung")}
  description={t("Projekt für die neue Sitzung wählen")}
>
  <Command.Input bind:value={query} placeholder={t("Neue Sitzung in Projekt …")} />
  <Command.List>
    <Command.Empty>{t("Kein Projekt passt zu „{q}“.", { q })}</Command.Empty>
    {#each rows as r (r.key)}
      <Command.Item value={r.key} onSelect={() => pick(r.run)}>
        {#if r.group}<LayersIcon class="text-primary size-3.5" />{:else}<TerminalIcon class="size-3.5" />{/if}
        <span class="truncate" title={r.name}
          >{#each r.name.split("") as ch, i}<span class={r.marks.includes(i) ? "text-primary" : ""}>{ch}</span>{/each}</span
        >
        <span class="text-muted-foreground min-w-0 flex-1 truncate text-ui" title={r.dir}>{r.dir}</span>
        {#if r.key === (current.group ? `group:${current.group.name}` : current.repo?.path)}
          <span class="text-muted-foreground shrink-0 text-meta">{t("aktuell")}</span>
        {:else if !r.group && sessions.running.has(r.key)}
          <span class="text-primary shrink-0 text-meta">{t("läuft")}</span>
        {/if}
      </Command.Item>
    {/each}
  </Command.List>
</Command.Dialog>
