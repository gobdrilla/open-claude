<script lang="ts" module>
  import { invoke } from "@tauri-apps/api/core";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import FileCodeIcon from "@lucide/svelte/icons/file-code";
  import GitBranchIcon from "@lucide/svelte/icons/git-branch";
  import { notices } from "$lib/notices.svelte";
  import type { Repo } from "$lib/projects.svelte";

  // Auch +page.svelte braucht diese drei: Strg+1/2/3, Strg+Umschalt+E und die Git-Ansicht.
  export const isUnity = (repo: Repo) => repo.kind === "Unity";

  export const ROW_VIEWS = [
    ["Claude", "term", TerminalIcon, "view.claude"],
    ["Editor", "edit", FileCodeIcon, "view.editor"],
    ["Git", "git", GitBranchIcon, "view.git"],
  ] as const;

  export async function reveal(repo?: Repo) {
    if (!repo) return;
    try {
      await invoke("reveal", { path: repo.path });
    } catch (e) {
      notices.notice = String(e);
    }
  }
</script>

<script lang="ts">
  import { tick } from "svelte";
  import { keyCmd } from "$lib/keys.svelte";
  import { ContextMenu, DropdownMenu } from "bits-ui";
  import { Badge, Button, Command, IconButton, TextButton, menuContent, menuItem, menuSeparator, menuShortcut } from "$lib/atelier-ui";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import FolderIcon from "@lucide/svelte/icons/folder";
  import FolderDownIcon from "@lucide/svelte/icons/folder-down";
  import FolderInputIcon from "@lucide/svelte/icons/folder-input";
  import FolderPlusIcon from "@lucide/svelte/icons/folder-plus";
  import LayersIcon from "@lucide/svelte/icons/layers";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import RefreshIcon from "@lucide/svelte/icons/refresh-cw";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import SparklesIcon from "@lucide/svelte/icons/sparkles";
  import StarIcon from "@lucide/svelte/icons/star";
  import UserPlusIcon from "@lucide/svelte/icons/user-plus";
  import XIcon from "@lucide/svelte/icons/x";
  import GroupDialog, { type RepoGroup } from "$lib/components/GroupDialog.svelte";
  import SessionOverview from "$lib/components/start/SessionOverview.svelte";
  import TrashDialog from "$lib/components/start/TrashDialog.svelte";
  import UnityCloseDialog from "$lib/components/unity/UnityCloseDialog.svelte";
  import { confirm } from "$lib/confirm.svelte";
  import { FILES_APP } from "$lib/editor.logic";
  import { keyText, withKey } from "$lib/keys.svelte";
  import { fuzzy } from "$lib/fuzzy";
  import { git, forge } from "$lib/git";
  import { dropGit } from "$lib/gitstore.svelte";
  import { LOCALE, t } from "$lib/i18n";
  import { VIEW_OPEN, endSession, launch, launchFree, launchGroup, nav, openEdit, openGit, openSessionTab, startList } from "$lib/nav.svelte";
  import { addPath, isFree, projects, rescan, scanned, split, togglePin, unlist } from "$lib/projects.svelte";
  import { profileName } from "$lib/projectskills.svelte";
  import { label, sessionOf, sessions } from "$lib/sessions.svelte";
  import { settings } from "$lib/settings";
  import { unity, unityBadgeText, type UnityInfo } from "$lib/unity";
  import { age, clipTitle, cn } from "$lib/utils";

  // Was ausserhalb der Liste liegt (Home-Ordner, Fensterschliessen, Dialoge der Seite), kommt von +page.svelte.
  let {
    home,
    mac,
    altHeld,
    onclone,
    oncreate,
    onjoin,
    onpickroot: pickRoot,
    onsettings,
    onhelp,
    onclose,
  }: {
    home: string;
    mac: boolean;
    altHeld: boolean;
    onclone: () => void;
    oncreate: () => void;
    onjoin: () => void;
    onpickroot: () => void;
    onsettings: () => void;
    onhelp: () => void;
    onclose: () => void;
  } = $props();

  // Farben wie auf GitHub, damit die Sprache ohne Lesen erkennbar ist.
  const LANG_COLOR: Record<string, string> = {
    Rust: "#dea584",
    Go: "#00add8",
    "C#": "#178600",
    "F#": "#b845fc",
    Python: "#3572a5",
    Java: "#b07219",
    Kotlin: "#a97bff",
    PHP: "#4f5d95",
    Ruby: "#701516",
    Swift: "#f05138",
    "C++": "#f34b7d",
    TypeScript: "#3178c6",
    JavaScript: "#f1e05a",
    Unity: "#a4a4a4",
    Tauri: "#24c8db",
    Godot: "#478cbf",
    Unreal: "#a4a4a4",
    Flutter: "#02569b",
    "Next.js": "#a4a4a4",
    Nuxt: "#00dc82",
    SvelteKit: "#ff3e00",
    Angular: "#dd0031",
    Django: "#44b78b",
  };
  /** Badges: der Projekttyp sagt mehr als die Sprache (Unity statt C#). */
  // Ohne erkannten Typ ist kind die Hauptsprache: dann weiter alle Sprachen zeigen.
  const tags = (repo: Repo) => (repo.kind && !repo.langs?.includes(repo.kind) ? [repo.kind] : (repo.langs ?? []));

  let query = $state("");
  let selected = $state("");
  // Command always keeps one row selected; show it only once the user navigates, hovers or types.
  let navigated = $state(false);
  const showSelected = $derived(navigated || query !== "");
  let input = $state<HTMLInputElement | null>(null);
  // Gruppe im Dialog; orig = bisheriger Name (null = neu)
  let groupEdit = $state<{ orig: string | null; g: RepoGroup } | null>(null);
  let trash = $state<ReturnType<typeof TrashDialog>>();

  const hits = $derived.by(() => {
    const q = query.trim();
    return projects.repos
      .map((repo) => {
        const [dir, name] = split(repo.rel);
        // Name zaehlt doppelt: wer "backend" tippt, meint das Projekt, nicht den Ordner.
        const onName = fuzzy(name, q);
        const onPath = fuzzy(repo.rel, q);
        // "rust" oder "c#" tippen soll die passenden Projekte zeigen, aber nie vor Namenstreffern.
        const onLang = q.length > 1 ? fuzzy([repo.kind, ...(repo.langs ?? [])].filter(Boolean).join(" "), q) : null;
        if (!onName && !onPath && !onLang) return null;
        return {
          repo,
          dir,
          name,
          marks: onName?.hits ?? [],
          score: Math.max(
            (onName?.score ?? -99) * 2,
            onPath?.score ?? -99,
            (onLang?.score ?? -99) - 10,
          ),
        };
      })
      .filter((m) => m !== null)
      .sort((a, b) => (q ? b.score - a.score : a.repo.rel.localeCompare(b.repo.rel)));
  });

  // Only by name: a member match would put the group on top and Enter would launch it instead of the project.
  const shownGroups = $derived(query.trim() ? projects.repoGroups.filter((g) => fuzzy(g.name, query.trim())) : projects.repoGroups);

  /** Angepinntes zuerst, dann Laufendes, sonst nach Ordner gruppiert — bei Suche eine Liste nach Relevanz. */
  const groups = $derived.by(() => {
    // Laufende Sessions oben, sonst bleibt die Reihenfolge (sort ist stabil).
    const pinned = hits
      .filter((h) => projects.pins.includes(h.repo.path))
      .sort((a, b) => +sessions.running.has(b.repo.path) - +sessions.running.has(a.repo.path));
    const live = hits.filter((h) => !projects.pins.includes(h.repo.path) && sessions.running.has(h.repo.path));
    const rest = hits.filter((h) => !projects.pins.includes(h.repo.path) && !sessions.running.has(h.repo.path));
    const head = [
      ...(pinned.length ? [{ heading: t("Angepinnt"), items: pinned }] : []),
      ...(live.length ? [{ heading: t("Aktiv"), items: live }] : []),
    ];

    if (query.trim()) return [...head, { heading: "", items: rest }];

    const by = new Map<string, typeof hits>();
    for (const h of rest) {
      // Einzelprojekte liegen ausserhalb des Dev-Ordners, ihr Pfad sagt dort nichts
      const top = projects.extra.includes(h.repo.path) ? t("Einzeln hinzugefügt") : h.dir.split(/[\\/]/)[0] || t("Direkt im Ordner");
      (by.get(top) ?? by.set(top, []).get(top)!).push(h);
    }
    return [...head, ...[...by].map(([heading, items]) => ({ heading, items }))];
  });

  const flat = $derived(groups.flatMap((g) => g.items));
  // Gruppe markiert: kein Projekt, sonst wirkten Strg+P/G/E aufs erste Repo
  const current = $derived(selected.startsWith("group:") ? undefined : (flat.find((h) => h.repo.path === selected) ?? flat[0]));

  async function saveGroup(orig: string | null, g: RepoGroup) {
    projects.repoGroups = orig === null ? [...projects.repoGroups, g] : projects.repoGroups.map((x) => (x.name === orig ? g : x));
    // Laufende Sitzung behaelt ihre Ordner bis zum Neustart, nur der Name zieht mit
    for (const s of sessions.list) if (orig !== null && s.group === orig) s.group = g.name;
    groupEdit = null;
    await settings.set("repoGroups", $state.snapshot(projects.repoGroups));
  }

  async function deleteGroup(name: string) {
    if (!(await confirm(t("Die Projekte selbst bleiben unverändert."), t("Löschen"), t("Gruppe „{name}“ löschen?", { name })))) return;
    projects.repoGroups = projects.repoGroups.filter((g) => g.name !== name);
    await settings.set("repoGroups", $state.snapshot(projects.repoGroups));
  }

  // Account-wide usage limits from any session panel (footer of the start page).
  const LIMIT_NAME: Record<string, string> = { five_hour: "5 h", seven_day: t("Woche") };
  const limits = $derived(
    (Object.values(sessions.panels).find((p) => p.limits?.length)?.limits ?? []).flatMap((l) => (LIMIT_NAME[l.kind] ? [[LIMIT_NAME[l.kind], l] as const] : [])),
  );
  // Group heads stay below the uppercase section heads (Wartet auf dich / Projekte)
  const subHead = "[&_[data-command-group-heading]]:text-meta [&_[data-command-group-heading]]:font-normal";
  // Click/Enter on the start page always opens Claude.
  const openRepo = (repo: Repo) => launch(repo);

  /** Nach Klonen/Hinzufuegen neu einlesen und das Projekt markieren. */
  export async function cloned(path: string) {
    const hit = await addPath(path);
    if (hit) {
      query = "";
      // Der Suchwechsel waehlt per afterTick (Microtasks) den ersten Eintrag, daher danach setzen.
      await new Promise((r) => setTimeout(r));
      selected = hit.path;
    }
  }

  async function addProject() {
    const picked = await invoke<string | null>("pick_path", { directory: true, title: t("Projektordner hinzufügen"), defaultPath: projects.root || home });
    if (typeof picked === "string") await cloned(picked);
  }

  // ---------- Unity ----------

  // unity_info je Repo nur bei Bedarf holen (nicht beim Scan fuer alle): lazy beim Sichtbarwerden in der Liste.
  let unityInfo = $state<Record<string, UnityInfo>>({});
  const unityInfoLoading = new Set<string>();

  async function loadUnityInfo(path: string, force = false) {
    if (!force && (unityInfo[path] || unityInfoLoading.has(path))) return;
    unityInfoLoading.add(path);
    try {
      unityInfo[path] = await unity.info(path);
    } catch {
      // Badge zeigt dann einfach nur "Unity" ohne Status weiter an.
    }
    unityInfoLoading.delete(path);
  }

  /** Feuert `cb` einmalig, wenn das Element in den Sichtbereich der Liste scrollt. */
  function onVisible(node: Element, cb: () => void) {
    const io = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) {
        cb();
        io.disconnect();
      }
    });
    io.observe(node);
    return { destroy: () => io.disconnect() };
  }

  async function openUnityEditor(repo: Repo) {
    try {
      // Kehrt erst zurueck, wenn der Editor laeuft (bis 180 s).
      await unity.open(repo.path);
    } catch (e) {
      notices.notice = String(e);
    }
    await loadUnityInfo(repo.path, true);
  }

  let unityClosePath = $state<string | null>(null);

  async function setupUnity(repo: Repo) {
    try {
      const log = await unity.setup(repo.path);
      notices.okNotice = log.trim().split("\n").slice(-2).join(" · ") || t("Unity-Support eingerichtet.");
    } catch (e) {
      notices.notice = String(e);
    }
    await loadUnityInfo(repo.path, true);
  }

  async function browse(repo: Repo) {
    try {
      const remotes = await git.remotes(repo.path);
      const r = remotes.find((r) => r.name === "origin") ?? remotes[0];
      const url = r && (await forge.webUrl(r.url));
      if (!url) throw t("Kein Remote mit Web-Adresse.");
      await forge.openUrl(url);
    } catch (e) {
      notices.notice = String(e);
    }
  }

  scanned.done = () => input?.focus();

  startList.show = async (from) => {
    if (from && flat.some((h) => h.repo.path === from)) selected = from;
    navigated = false;
    await tick();
    input?.focus();
  };

  export const selectedRepo = () => current?.repo;
  /** Ein Dialog der Liste ist offen; +page.svelte sperrt dann ihre Kuerzel. */
  export const dialogOpen = () => !!groupEdit || !!unityClosePath || !!trash?.isOpen();

  /** Tasten der Startseite; +page.svelte ruft das erst, wenn weder Dialog noch Menue dran sind. */
  export function handleKey(e: KeyboardEvent) {
    // Offenes Menue (+ Projekt, Kontextmenue): die Kuerzel wirkten sonst darunter weiter.
    if (document.querySelector('[role="menu"]')) return;
    const cmd = keyCmd(e, "list");
    // Alt+1..9: n-th hit in its last view.
    const nth = cmd?.startsWith("start.open") ? flat[Number(cmd.slice(10)) - 1] : undefined;
    if (nth) {
      openRepo(nth.repo);
    } else if (cmd === "start.search") {
      input?.select();
    } else if (cmd === "start.rescan") {
      rescan();
    } else if (cmd === "start.root") {
      pickRoot();
    } else if (cmd === "start.pin") {
      if (current) togglePin(current.repo.path);
    } else if (cmd === "start.create") {
      oncreate();
    } else if (cmd === "start.clone") {
      onclone();
    } else if (cmd === "start.free") {
      launchFree();
    } else if (e.key === "Escape") {
      if (query) query = "";
      else onclose();
    } else {
      // Tippen sucht immer, auch wenn der Fokus auf einem Knopf oder nirgends liegt; das Zeichen landet dann im Feld.
      const typed = e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey;
      if (typed && !(e.target instanceof Element && e.target.closest("input, textarea, [contenteditable]"))) input?.focus();
      return;
    }
    e.preventDefault();
  }

  // Home-Ordner als ~ (alle Plattformen); bis homeDir() da ist, wenigstens das Windows-Muster.
  const short = $derived.by(() => {
    if (!projects.root) return t("Kein Dev-Ordner");
    const h = home.replace(/[\\/]+$/, "");
    if (h && (projects.root === h || projects.root.startsWith(h + "/") || projects.root.startsWith(h + "\\"))) return "~" + projects.root.slice(h.length);
    return projects.root.replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+/, "~");
  });
</script>

<Command.Root
  data-ui="start"
  shouldFilter={false}
  bind:value={selected}
  loop
  onkeydown={(e) => {
    if (/^(Arrow(Up|Down)|Home|End|Page(Up|Down))$/.test(e.key)) navigated = true;
  }}
  class="flex-1 rounded-none! bg-transparent p-0 {nav.view !== 'list' ? 'hidden!' : ''}"
>
  <div data-ui="start.toolbar" class="border-border flex items-center gap-2 border-b py-1 pr-2 pl-2">
    <div class="flex-1 [&_[data-slot=command-input-wrapper]]:p-0">
      <Command.Input
        bind:ref={input}
        bind:value={query}
        placeholder={t("Projekt suchen")}
        autofocus
        class="h-12! text-body!"
      />
    </div>
    <!-- Belongs to the list it reloads, not to the three actions. -->
    <IconButton size="md" onclick={rescan} label={withKey(t("Neu einlesen"), "start.rescan")}><RefreshIcon class="size-3.5 {projects.scanning ? 'animate-spin' : ''}" /></IconButton>
    <!-- At most three actions, all labelled except the gear; the rest lives in the + Projekt menu and the settings. -->
    <div class="flex items-center gap-1.5">
      <Button
        variant="ghost"
        size="sm"
        class="gap-1.5 {sessions.list.some((s) => isFree(s.repo)) ? 'text-primary' : ''}"
        onclick={launchFree}
        title={withKey(t("Claude im Home-Ordner starten, ohne Git"), "start.free")}><TerminalIcon class="size-3.5" /> {t("Claude ohne Projekt")}</Button
      >
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}
            <Button {...props} size="sm" class="gap-1.5"><PlusIcon class="size-3.5" /> {t("Projekt")} <ChevronDownIcon class="size-3" /></Button>
          {/snippet}
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content align="end" sideOffset={4} class={cn(menuContent, "min-w-56 rounded-lg shadow-lg")}>
            {#each [
              [FolderDownIcon, t("Repo klonen …"), keyText("start.clone"), onclone],
              [FolderPlusIcon, t("Neues Repo anlegen …"), keyText("start.create"), oncreate],
              [FolderInputIcon, t("Ordner hinzufügen …"), "", addProject],
              [UserPlusIcon, t("Sitzung beitreten …"), "", onjoin],
              [FolderIcon, t("Dev-Ordner wechseln …"), keyText("start.root"), pickRoot],
            ] as const as [Icon, label, key, onSelect], i (label)}
              {#if i === 4}<DropdownMenu.Separator class={menuSeparator} />{/if}
              <DropdownMenu.Item class={cn(menuItem, "py-1.5")} {onSelect}>
                <Icon class="text-muted-foreground size-3.5" />
                <span class="flex-1">{label}</span>
                {#if key}<kbd class={menuShortcut}>{key}</kbd>{/if}
              </DropdownMenu.Item>
            {/each}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <Button variant="ghost" size="icon-sm" class="text-muted-foreground" title={t("Einstellungen")} aria-label={t("Einstellungen")} onclick={onsettings}
        ><SettingsIcon class="size-4" /></Button
      >
    </div>
  </div>

  <!-- Alt held: the selected row shows its Alt+N like the others instead of the view actions. -->
  <Command.List
    data-ui="start.list"
    aria-label={t("Projekte")}
    class="max-h-none flex-1 overflow-y-auto {showSelected
      ? ''
      : '[&_[data-selected]]:bg-transparent! [&_[data-selected]_.row-actions]:hidden! [&_[data-selected]_.row-meta]:visible! [&_[data-selected]_.row-meta]:flex!'} {altHeld
      ? '[&_[data-selected]_.row-actions]:hidden! [&_[data-selected]_.row-meta]:visible! [&_[data-selected]_.row-meta]:flex!'
      : ''}"
    onpointermove={() => (navigated = true)}
    onpointerleave={() => (navigated = false)}
  >
    {#if projects.error}
      <p class="text-destructive px-4 py-6 text-body">{projects.error}</p>
    {:else if projects.scanning && projects.repos.length === 0}
      <p class="text-muted-foreground px-4 py-6 text-body">{t("Lese Git-Repos …")}</p>
    {:else}
      <Command.Empty class="px-4 py-6 text-left text-body">
        {projects.repos.length
          ? t("Kein Projekt passt zu „{q}“.", { q: query.trim() })
          : projects.root
            ? t("Hier liegen keine Git-Repos.")
            : `${withKey(t("Noch keine Projekte: Ordner hinzufügen oder Dev-Ordner wählen"), "start.root")}.`}
      </Command.Empty>
      {#if nav.view === "list" && sessions.list.some((s) => sessions.tabs[s.id] === "ask") && !query.trim()}
        <SessionOverview
          items={sessions.list.map((s) => ({ id: s.id, name: label(s), state: sessions.tabs[s.id], panel: sessions.panels[s.id] }))}
          onopen={openSessionTab}
        />
        <h2 class="text-muted-foreground text-meta flex gap-1.5 px-3 pt-4 font-semibold tracking-wide uppercase">
          {t("Projekte")} <span class="font-normal">{projects.repos.length}</span>
        </h2>
      {/if}
      {#if shownGroups.length}
        <Command.Group heading={t("Gruppen")} class={subHead}>
          {#each shownGroups as g (g.name)}
            {@const live = sessions.list.some((s) => s.group === g.name)}
            {@const members = g.paths.map((p) => split(projects.repos.find((r) => r.path === p)?.rel ?? p)[1]).join(" · ")}
            <ContextMenu.Root>
              <ContextMenu.Trigger>
                {#snippet child({ props })}
                  <Command.Item {...props} value={`group:${g.name}`} onSelect={() => launchGroup(g)} class="gap-3 px-3 py-2">
                    <span class="bg-primary/15 text-primary grid size-6 place-items-center rounded-md"><LayersIcon class="size-3.5" /></span>
                    <div class="min-w-0 flex-1">
                      <div class="truncate text-body font-semibold" use:clipTitle={g.name}>{g.name}</div>
                      <div class="text-muted-foreground truncate text-meta" use:clipTitle={members}>{members}</div>
                    </div>
                    {#if live}
                      <Badge variant="outline" class="text-primary gap-1.5 text-meta">
                        <span class="size-2 animate-pulse rounded-full bg-current"></span>
                        {t("läuft")}
                      </Badge>
                    {/if}
                    <Badge variant="outline" class="text-muted-foreground text-meta">{t(g.paths.length === 1 ? "{n} Projekt" : "{n} Projekte", { n: g.paths.length })}</Badge>
                  </Command.Item>
                {/snippet}
              </ContextMenu.Trigger>
              <ContextMenu.Portal>
                <ContextMenu.Content class={cn(menuContent, "min-w-52 rounded-lg shadow-lg")}>
                  {@render repoItem(live ? t("Zur Claude-Sitzung") : t("Claude starten"), "", () => launchGroup(g))}
                  {@render repoItem(t("Bearbeiten …"), "", () => (groupEdit = { orig: g.name, g }))}
                  <ContextMenu.Separator class={menuSeparator} />
                  {@render repoItem(t("Gruppe löschen …"), "", () => deleteGroup(g.name), true)}
                </ContextMenu.Content>
              </ContextMenu.Portal>
            </ContextMenu.Root>
          {/each}
        </Command.Group>
      {/if}
      {#each groups as group (group.heading)}
        <Command.Group heading={group.heading || undefined} class={subHead}>
          {#each group.items as item (item.repo.path)}
            {@const nr = flat.indexOf(item) + 1}
            {@const pinned = projects.pins.includes(item.repo.path)}
            {@const running = sessions.running.has(item.repo.path)}
            {@const altKey = altHeld && nr <= 9 ? keyText(`start.open${nr}`, mac ? "" : "+") : ""}
            <!-- Rechtsklick waehlt die Zeile mit aus, damit klar ist, wofuer das Menue gilt -->
            <ContextMenu.Root onOpenChange={(o) => o && (selected = item.repo.path)}>
              <ContextMenu.Trigger>
                {#snippet child({ props })}
                  <Command.Item
                    {...props}
                    value={item.repo.path}
                    onSelect={() => openRepo(item.repo)}
                    class="gap-3 px-3 py-2"
                  >
                    <IconButton
                      size="bare"
                      tone="primary"
                      active={pinned}
                      class="-m-1 p-1 {pinned ? '' : 'opacity-50'}"
                      onpointerdown={(e) => e.stopPropagation()}
                      onclick={(e) => {
                        e.stopPropagation();
                        togglePin(item.repo.path);
                      }}
                      label={pinned ? t("Nicht mehr anpinnen") : t("Anpinnen")}
                      title={undefined}
                      aria-pressed={pinned}
                    >
                      <StarIcon class="size-4 {pinned ? 'fill-current' : ''}" />
                    </IconButton>

                    <!-- Der Name behaelt immer Platz, ein langer Branch kuerzt sich zuerst. -->
                    <div class="flex-1 {running ? 'min-w-2/5' : 'min-w-1/4 group-data-selected/command-item:min-w-0 sm:min-w-2/5 sm:group-data-selected/command-item:min-w-0'}">
                      <div class="flex items-center gap-2">
                        <div class="truncate text-body font-semibold" use:clipTitle={item.name}>
                          {#each item.name.split("") as ch, i}<span
                              class={item.marks.includes(i) ? "text-primary" : ""}>{ch}</span
                            >{/each}
                        </div>
                        {#if running}
                          <Badge variant="outline" class="text-primary -my-1 shrink-0 gap-1.5 pr-0.5 text-meta">
                            <span class="size-2 animate-pulse rounded-full bg-current"></span>
                            {t("läuft")}
                            <IconButton
                              size="xs"
                              tone="danger"
                              onpointerdown={(e) => e.stopPropagation()}
                              onclick={(e) => {
                                e.stopPropagation();
                                const s = sessionOf(item.repo.path);
                                if (s) endSession(s.id);
                              }}
                              label={t("Sitzung beenden")}><XIcon class="size-3" /></IconButton
                            >
                          </Badge>
                        {/if}
                      </div>
                      {#if item.dir}
                        <div class="text-muted-foreground truncate font-mono text-meta" title={item.dir}>
                          {item.dir}
                        </div>
                      {/if}
                    </div>

                    {@const prof = profileName(item.repo)}
                    <!-- Meta gives way to the view actions on hover/keyboard selection. Laeuft eine Sitzung, bleibt die Breite dabei
                         gleich (min-w-52 = Platz der drei Aktionen): sonst spraenge das Schild samt X unter dem Zeiger weg.
                         Ohne Uebergang, sonst laegen die Schilder noch 150 ms ueber den Aktionen. -->
                    <div class="relative flex items-center {running ? 'min-w-52' : 'min-w-0'}">
                    <span class="row-meta flex min-w-0 items-center gap-3 {running ? 'flex-1 justify-end group-data-selected/command-item:invisible **:transition-none' : 'group-data-selected/command-item:hidden'}">
                      {#if prof}
                        <Badge variant="outline" class="text-muted-foreground gap-1 text-meta" title={t("Skill-Profil")}>
                          <SparklesIcon class="size-3" />
                          {prof}
                        </Badge>
                      {/if}

                      {#each tags(item.repo) as lang (lang)}
                        {#if lang === "Unity"}
                          {@const uinfo = unityInfo[item.repo.path]}
                          <span class="max-sm:hidden" use:onVisible={() => loadUnityInfo(item.repo.path)}>
                            <Badge variant="outline" class="text-muted-foreground gap-1.5 text-meta">
                              <span
                                class="size-2 rounded-full {uinfo?.editorOpen ? 'bg-success' : ''}"
                                style={uinfo?.editorOpen ? "" : `background:${LANG_COLOR.Unity}`}
                                title={uinfo ? (uinfo.editorOpen ? t("Editor offen") : t("Editor zu")) : ""}
                              ></span>
                              {unityBadgeText(uinfo)}
                            </Badge>
                          </span>
                        {:else}
                          <Badge variant="outline" class="text-muted-foreground gap-1.5 text-meta max-sm:hidden">
                            <span
                              class="size-2 rounded-full"
                              style="background:{LANG_COLOR[lang] ?? 'var(--muted-foreground)'}"
                            ></span>
                            {lang}
                          </Badge>
                        {/if}
                      {/each}

                      {#if item.repo.branch}
                        <Badge variant="outline" class="text-muted-foreground min-w-14 shrink gap-1 font-mono text-meta">
                          <GitBranchIcon class="size-3 shrink-0" />
                          <span class="truncate" use:clipTitle={item.repo.branch}>{item.repo.branch}</span>
                        </Badge>
                      {/if}
                      <!-- Alt+1..9 hint replaces the age only while Alt is held -->
                      {#if altKey}
                        <kbd class="text-muted-foreground border-border text-meta min-w-12 shrink-0 rounded border text-center font-mono"
                          >{altKey}</kbd
                        >
                      {:else}
                        <span class="text-muted-foreground w-12 shrink-0 text-right font-mono text-meta tabular-nums">
                          {age(item.repo.last_commit)}
                        </span>
                      {/if}
                    </span>
                    <!-- Only the selected row renders its actions: 3 buttons per row cost ~24k nodes at 300 projects. -->
                    {#if selected === item.repo.path}
                    <div class="row-actions -my-1 hidden items-center gap-0.5 group-data-selected/command-item:flex {running ? 'absolute inset-y-0 right-0' : ''}">
                      {#each ROW_VIEWS as [name, key, Icon, view] (key)}
                        <Button
                          variant="ghost"
                          size="xs"
                          class="text-ui gap-1.5 {key === 'term' && sessions.running.has(item.repo.path) ? 'text-primary' : ''}"
                          title={withKey(name, view)}
                          onpointerdown={(e) => e.stopPropagation()}
                          onclick={(e) => {
                            e.stopPropagation();
                            VIEW_OPEN[key](item.repo);
                          }}><Icon class="size-3.5" /> {name}</Button
                        >
                      {/each}
                    </div>
                    {/if}
                    </div>
                  </Command.Item>
                {/snippet}
              </ContextMenu.Trigger>
              <ContextMenu.Portal>
                <ContextMenu.Content
                  class={cn(menuContent, "min-w-52 rounded-lg shadow-lg")}
                >
                  {@render repoItem(sessions.running.has(item.repo.path) ? t("Zur Claude-Sitzung") : t("Claude starten"), keyText("view.claude"), () => launch(item.repo))}
                  {#if sessions.running.has(item.repo.path)}
                    {@render repoItem(t("Weitere Claude-Sitzung"), "", () => launch(item.repo, true))}
                  {/if}
                  {@render repoItem("Editor", keyText("view.editor"), () => openEdit(item.repo))}
                  {@render repoItem(t("Git-Ansicht"), keyText("view.git"), () => openGit(item.repo))}
                  <ContextMenu.Separator class={menuSeparator} />
                  {@render repoItem(t("Im {app} zeigen", { app: FILES_APP }), keyText("project.reveal"), () => reveal(item.repo))}
                  {@render repoItem(t("Im Browser öffnen"), "", () => browse(item.repo))}
                  {@render repoItem(t("Pfad kopieren"), "", () => navigator.clipboard.writeText(item.repo.path))}
                  {@render repoItem(pinned ? t("Nicht mehr anpinnen") : t("Anpinnen"), keyText("start.pin"), () => togglePin(item.repo.path))}
                  {@render repoItem(t("Repo-Gruppe erstellen …"), "", () => (groupEdit = { orig: null, g: { name: "", paths: [item.repo.path] } }))}
                  {#if isUnity(item.repo)}
                    <ContextMenu.Separator class={menuSeparator} />
                    {@render repoItem(t("Unity-Editor öffnen"), "", () => openUnityEditor(item.repo))}
                    {@render repoItem(t("Unity-Editor schließen …"), "", () => (unityClosePath = item.repo.path))}
                    {@render repoItem(t("Unity-Support einrichten"), "", () => setupUnity(item.repo))}
                  {/if}
                  <ContextMenu.Separator class={menuSeparator} />
                  {#if projects.extra.includes(item.repo.path)}
                    {@render repoItem(t("Aus der Liste entfernen"), "", () => (dropGit(item.repo.path), unlist(item.repo.path)))}
                  {:else}
                    {@render repoItem(t("Vom Gerät löschen …"), "", () => trash?.ask(item.repo), true)}
                  {/if}
                </ContextMenu.Content>
              </ContextMenu.Portal>
            </ContextMenu.Root>
          {/each}
        </Command.Group>
      {/each}
    {/if}
  </Command.List>
</Command.Root>

<!-- Nur Status und Tastenhinweise; Aktionen und Einstellungen sitzen oben in der Suchleiste -->
<footer
  data-ui="start.statusbar"
  class="bg-chrome border-border text-muted-foreground flex items-center gap-4 border-t px-3.5 py-1.5 text-meta whitespace-nowrap {nav.view !== 'list'
    ? 'hidden'
    : ''}"
>
  {#if limits.length}
    <span class="tabular-nums" title={t("Nutzungslimits des Claude-Kontos")}>
      Limits {limits.map(([name, l]) => `${name} ${Date.parse(l.resetsAt ?? "") <= Date.now() ? 0 : Math.round(l.percentUsed)} %`).join(" · ")}
    </span>
  {/if}
  <span class="flex-1"></span>
  <span class="tabular-nums">
    {flat.length === projects.repos.length ? t("{n} Projekte", { n: projects.repos.length }) : t("{n} von {total}", { n: flat.length, total: projects.repos.length })}
  </span>
  <TextButton
    class="max-w-44 gap-1 font-mono"
    onclick={pickRoot}
    title={projects.root ? `${withKey(t("Dev-Ordner wechseln"), "start.root")}: ${projects.root}` : withKey(t("Dev-Ordner wählen"), "start.root")}
    ><FolderIcon class="size-3 shrink-0" /><span class="truncate">{short}</span></TextButton
  >
  <span class="flex items-center gap-1 opacity-70">
    {#if projects.scanning}{t("Lese ein …")}{:else if projects.fromCache}{t("Stand gespeichert")}{:else if projects.scannedAt}{t("aktualisiert {time}", {
        time: new Date(projects.scannedAt).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" }),
      })}{/if}
  </span>
  <TextButton tone="plain" class="gap-1.5" onclick={onhelp}>
    {@render kbd("F1")} {t("Hilfe")}
  </TextButton>
</footer>

{#snippet repoItem(label: string, key: string, onSelect: () => void, destructive = false)}
  <ContextMenu.Item
    class={cn(menuItem, "py-1.5", destructive && "text-destructive")}
    {onSelect}
  >
    <span class="flex-1">{label}</span>
    {#if key}<kbd class={menuShortcut}>{key}</kbd>{/if}
  </ContextMenu.Item>
{/snippet}

{#snippet kbd(key: string)}
  <kbd class="bg-secondary text-foreground/80 border-border rounded border px-1.5 py-px font-mono text-[10px]">{key}</kbd>
{/snippet}

<GroupDialog
  group={groupEdit?.g ?? null}
  repos={projects.repos}
  taken={projects.repoGroups.map((g) => g.name).filter((n) => n !== groupEdit?.orig)}
  onsave={(g) => saveGroup(groupEdit?.orig ?? null, g)}
  oncancel={() => (groupEdit = null)}
/>

<TrashDialog bind:this={trash} />

<UnityCloseDialog bind:path={unityClosePath} onclosed={(p) => loadUnityInfo(p, true)} />
