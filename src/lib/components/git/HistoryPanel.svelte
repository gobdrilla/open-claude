<script lang="ts">
  import { LOCALE, t } from "$lib/i18n";
  import Notice from "$lib/components/Notice.svelte";
  import { Badge, Button, ConfirmDialog, ContextItem, DiffDialog, Input, LinkedText, PromptDialog, Row, TextButton, Textarea, fileIcon, menuContent, menuSeparator } from "$lib/atelier-ui";
  import { age, cn } from "$lib/utils";
  import { tick, untrack } from "svelte";
  import { ContextMenu } from "bits-ui";
  import { forge, git, type Commit, type CommitDetail, type ResetMode } from "$lib/git";
  import { findLinks } from "$lib/extensions.logic";
  import { linkers, loadRepo } from "$lib/extensions.svelte";
  import { createLayout, type Row as GraphRow } from "$lib/graph";
  import { fileDiff, parseDiff, stat, type FileStatus } from "$lib/diff";
  import { dirname } from "$lib/tree";
  import { ask } from "$lib/ask.svelte";
  import { gitCmds, usesFile, type GitCmd } from "$lib/gitcmds.svelte";
  import { reviewCount, sendReview } from "$lib/review.svelte";
  import { theme } from "$lib/theme.svelte";
  import Splitter, { stored } from "$lib/components/Splitter.svelte";
  import RebaseDialog from "./RebaseDialog.svelte";
  import TagDialog from "./TagDialog.svelte";
  import type { RebaseStep } from "$lib/rebase.logic";
  import SearchIcon from "@lucide/svelte/icons/search";
  import CopyIcon from "@lucide/svelte/icons/copy";

  let { repo, onchange, busy, track, jumpTo = null, refreshKey = 0, onedit, oncommand }: {
    repo: string;
    /** Run a custom command (Settings › Git) with these vars. */
    oncommand?: (c: GitCmd, vars: Record<string, string>) => void;
    /** Open the current version of a file in the editor. */
    onedit?: (path: string, line?: number) => void;
    /** Laeuft gerade eine Git-Aktion: keine zweite starten. Anzeige macht GitView ueber track. */
    busy: boolean;
    track: <T>(label: string, action: () => Promise<T>) => Promise<T>;
    onchange: () => void;
    jumpTo?: string | null;
    /** Aendert der Aufrufer nach jeder Aktion, dann laedt der Verlauf neu. */
    refreshKey?: number;
  } = $props();

  const cmds = $derived(gitCmds.filter((g) => !usesFile(g)));
  const PAGE = 200;
  // Farben pro Graph-Spur, per Index zyklisch. Hell: gleiche Hues, oklch L 0.55.
  const DARK = ["#5aa9e6", "#e6875a", "#7ec850", "#c85fd6", "#e6c15a", "#5ae6c1", "#e65a7c", "#a9a9e6"];
  const LIGHT = ["#0077bd", "#b64e10", "#478416", "#964bb4", "#916a00", "#008474", "#bf395b", "#6568b6"];
  const PALETTE = $derived(theme.dark ? DARK : LIGHT);
  // Autor-Avatar: feste Farbe je Name, Initialen aus bis zu zwei Wörtern.
  const hash = (s: string) => [...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7);
  const initials = (s: string) =>
    s
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0].toUpperCase())
      .join("");
  // Muss der Zeilenhoehe (h-[26px]) entsprechen, sonst reissen die Linien zwischen den Zeilen ab.
  const ROW_H = 26;
  const LANE_W = 14;

  // raw: pages are only replaced or appended, and deep proxies made every pass over thousands of commits slow.
  let commits = $state.raw<Commit[]>([]);
  let skip = $state(0);
  let loading = $state(false);
  let done = $state(false);
  let error = $state("");
  let query = $state("");
  let list: HTMLDivElement | null = $state(null);
  let detailH = $state(stored("git.detail", 220));

  let selected = $state<string | null>(null);
  let detail = $state<CommitDetail | null>(null);
  let detailLoading = $state(false);
  let detailError = $state("");
  /** Index der Datei im Diff-Dialog; null = zu. full = Body ganz zeigen. */
  let shown = $state<number | null>(null);
  let full = $state(false);

  // gen verwirft Seiten, die ein reload() ueberholt hat; pending teilt den laufenden Request.
  let gen = 0;
  let pending: Promise<void> | null = null;
  let remoteNames = $state<string[]>([]);

  /** keep: so viele Commits wie vorher laden, damit der Verlauf nach einer Aktion nicht an den Anfang springt. */
  function reload(keep = 0) {
    gen++;
    pending = null;
    commits = [];
    skip = 0;
    done = false;
    git.remotes(repo).then((r) => (remoteNames = r.map((x) => x.name))).catch(() => {});
    return loadMore(Math.max(PAGE, keep));
  }

  function loadMore(n = PAGE): Promise<void> {
    if (done) return Promise.resolve();
    const g = gen;
    return (pending ??= (async () => {
      loading = true;
      error = "";
      try {
        const page = await git.log(repo, null, skip, n);
        if (g !== gen) return;
        commits = [...commits, ...page];
        skip += page.length;
        if (page.length < n) done = true;
      } catch (e) {
        if (g === gen) error = String(e);
      } finally {
        if (g === gen) {
          loading = false;
          pending = null;
        }
      }
    })());
  }

  $effect(() => {
    repo;
    refreshKey;
    // reload liest loading/done, sonst Endlosschleife
    untrack(() => {
      const top = list?.scrollTop ?? 0;
      reload(commits.length)
        .then(() => tick())
        .then(() => list && (list.scrollTop = top));
    });
  });

  // Suche sieht nur geladene Commits: dafuer automatisch nachladen (begrenzt, danach per Knopf weiter).
  const SEARCH_STEP = 5000;
  let searchUntil = $state(SEARCH_STEP);
  $effect(() => {
    if (filtered && filtered.length < 50 && !done && !loading && !error && skip < searchUntil) untrack(() => loadMore());
  });

  // Only the visible rows are in the DOM: with hundreds of open branches every row draws one line per lane.
  let scrollTop = $state(0);
  let viewH = $state(0);
  let viewW = $state(0);
  const first = $derived(Math.max(0, Math.floor(scrollTop / ROW_H) - 10));
  const slice = $derived(commits.slice(first, first + Math.ceil(viewH / ROW_H) + 20));

  /** Scrolls to a commit; unfiltered rows outside the window are not rendered, so by index instead of element. */
  function reveal(sha: string, block: "nearest" | "center") {
    if (filtered) return void document.getElementById(`commit-${sha}`)?.scrollIntoView({ block });
    const i = commits.findIndex((c) => c.sha === sha);
    if (!list || i < 0) return;
    const top = i * ROW_H;
    if (block === "center") list.scrollTop = top - (list.clientHeight - ROW_H) / 2;
    else if (top < list.scrollTop) list.scrollTop = top;
    else if (top + ROW_H > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW_H - list.clientHeight;
  }

  function onScroll() {
    if (!list) return;
    scrollTop = list.scrollTop;
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - 400) loadMore();
  }

  let keyTimer: ReturnType<typeof setTimeout> | undefined;
  function onListKey(e: KeyboardEvent) {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const src = filtered ?? commits;
    const i = src.findIndex((c) => c.sha === selected);
    const next = src[i < 0 ? 0 : Math.max(0, Math.min(src.length - 1, i + step))];
    if (!next || next.sha === selected) return;
    // Markierung sofort, Detail erst wenn die Taste kurz ruht: Gedrueckthalten startet sonst ein git show pro Zeile.
    selected = next.sha;
    clearTimeout(keyTimer);
    keyTimer = setTimeout(() => selected === next.sha && select(next.sha), 120);
    reveal(next.sha, "nearest");
  }

  async function select(sha: string) {
    shown = null;
    full = false;
    selected = sha;
    detail = null;
    detailError = "";
    detailLoading = true;
    try {
      const d = await git.show(repo, sha);
      if (selected !== sha) return; // inzwischen anderer Commit gewaehlt
      detail = d;
      selected = d.commit.sha;
    } catch (e) {
      if (selected !== sha) return;
      detailError = String(e);
    }
    detailLoading = false;
  }

  const JUMP_PAGES = 10;

  // Sprung aus der Sidebar: Ref/SHA aufloesen, begrenzt nachladen, dann anzeigen und hinscrollen.
  async function jump(ref: string) {
    await select(ref);
    // git's "fatal: bad revision" reads like a usage error; ambiguous short prefixes keep git's own text.
    if (detailError.includes("bad revision") && !detailError.includes("ambiguous")) detailError = t("Kein Commit zu „{ref}“ gefunden.", { ref: ref.replace(/\^\{commit\}$/, "") });
    const sha = selected;
    if (!sha || detailError || sha !== detail?.commit.sha) return;
    for (let i = 0; i < JUMP_PAGES && !done && !error && !commits.some((c) => c.sha === sha); i++) await loadMore();
    if (!commits.some((c) => c.sha === sha)) {
      if (!error) error = t("Commit liegt weiter zurück – Details unten, zum Anzeigen im Verlauf weiter scrollen.");
      return;
    }
    await tick();
    reveal(sha, "center");
  }

  $effect(() => {
    const ref = jumpTo;
    if (ref) untrack(() => jump(ref));
  });

  // shortcut: lanes past MAX_LANES are not drawn (their commits sit on the last column); a horizontally scrollable graph would show them.
  const MAX_LANES = 32;
  // Pages only append; reload() bumps gen and starts over. Laying out only the new page keeps scrolling linear.
  let graph = createLayout(MAX_LANES);
  let laid: GraphRow[] = [];
  let laidGen = -1;
  const rows = $derived.by(() => {
    if (laidGen !== gen || commits.length < laid.length) {
      graph = createLayout(MAX_LANES);
      laid = [];
      laidGen = gen;
    }
    if (commits.length > laid.length) laid = laid.concat(graph(commits.slice(laid.length).map((c) => ({ sha: c.sha, parents: c.parents }))));
    return laid;
  });
  const lanes = $derived(
    // Every edge column is below the lane count entering or leaving its row.
    Math.min(MAX_LANES, rows.reduce((m, r) => Math.max(m, r.lane + 1, r.lanesIn, r.lanesOut), 1)),
  );
  // The graph takes at most 40 % of the list, the subject keeps the rest.
  const shownLanes = $derived(Math.min(lanes, Math.max(4, Math.floor((viewW * 0.4) / LANE_W))));

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    return commits.filter(
      (c) =>
        c.subject.toLowerCase().includes(q) ||
        c.author.toLowerCase().includes(q) ||
        c.sha.startsWith(q),
    );
  });

  // Ticket links (Einstellungen › Erweiterungen): only in the details and the row's context menu, never per list row.
  const links = $derived(linkers(repo));
  $effect(() => {
    loadRepo(repo);
  });
  const subjectLinks = $derived(detail ? findLinks(detail.commit.subject, links) : []);
  const bodyLinks = $derived(detail?.body ? findLinks(detail.body, links) : []);
  // "Mehr" only when the clamped body actually hides something.
  let bodyEl = $state<HTMLDivElement | null>(null);
  let clamped = $state(false);
  $effect(() => {
    void detail;
    if (bodyEl && !full) clamped = bodyEl.scrollHeight > bodyEl.clientHeight + 1;
  });

  const files = $derived(detail ? parseDiff(detail.diff) : []);
  const stats = $derived(files.map(stat));
  const total = $derived(stats.reduce((t, s) => ({ a: t.a + s.a, d: t.d + s.d }), { a: 0, d: 0 }));
  const cur = $derived(shown === null ? null : (files[shown] ?? null));
  const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
  // Commits reachable from HEAD (--topo-order lists children before parents). null: HEAD not loaded, allow everything.
  const onHead = $derived.by(() => {
    if (!commits.some((c) => c.refs.some((r) => r === "HEAD" || r.startsWith("HEAD -> ")))) return null;
    const s = new Set<string>();
    for (const c of commits) {
      if (c.refs.some((r) => r === "HEAD" || r.startsWith("HEAD -> ")) || s.has(c.sha)) {
        s.add(c.sha);
        for (const p of c.parents) s.add(p);
      }
    }
    return s;
  });

  function refBadges(refs: string[]) {
    return refs.map((r) => {
      const head = r.startsWith("HEAD");
      const tag = r.startsWith("tag: ");
      const remote = !tag && remoteNames.some((n) => r.startsWith(n + "/"));
      const label = tag ? r.slice(5) : r.includes(" -> ") ? r.split(" -> ")[1] : r;
      return { label, kind: head ? "head" : tag ? "tag" : remote ? "remote" : "local" };
    });
  }

  // Kuerzel und Farbe wie im ChangesPanel
  const STATUS: Record<FileStatus, [string, string]> = {
    modified: ["M", "text-warning"],
    added: ["A", "text-success"],
    deleted: ["D", "text-destructive"],
    renamed: ["R", "text-info"],
    copied: ["C", "text-info"],
  };

  async function run(label: string, action: () => Promise<unknown>) {
    if (busy) return;
    error = "";
    try {
      await track(label, action);
      onchange();
    } catch (e) {
      error = String(e);
    }
  }

  let tagSha = $state<string | null>(null);
  function doTag(name: string, message: string | null, push: boolean) {
    const sha = tagSha!;
    const dir = repo;
    tagSha = null;
    run("Tag", async () => {
      await git.tagCreate(dir, name, sha, message);
      if (push) await git.tagPush(dir, name);
    });
  }

  type Tone = "destructive" | "default";
  let confirm = $state<{ title: string; message: string; label: string; tone: Tone; run: () => Promise<void> } | null>(null);
  function askConfirm(title: string, message: string, label: string, tone: Tone, action: () => Promise<void>) {
    confirm = { title, message, label, tone, run: action };
  }
  async function doConfirm() {
    if (!confirm) return;
    const { title, run: action } = confirm;
    confirm = null;
    await run(title, action);
  }

  let prompt = $state<{ title: string; placeholder: string; run: (v: string) => Promise<void> } | null>(null);
  let promptValue = $state("");
  function askPrompt(title: string, placeholder: string, value: string, action: (v: string) => Promise<void>) {
    prompt = { title, placeholder, run: action };
    promptValue = value;
  }
  async function doPrompt() {
    if (!prompt) return;
    const { title, run: action } = prompt;
    const value = promptValue.trim();
    prompt = null;
    if (value) await run(title, () => action(value));
  }

  // Message dialog for squash and reword: prefilled text, destructive tone once the commit is on a remote.
  const PUSHED = t("Schon gepusht: danach ist ein Force-Push nötig, andere mit diesem Stand bekommen Konflikte.");
  let msgDlg = $state<{ title: string; action: string; message?: string; pushed: boolean; run: (m: string) => Promise<unknown> } | null>(null);
  let msgText = $state("");
  let note = $state("");
  const fullMessage = (d: CommitDetail) => d.commit.subject + (d.body ? "\n\n" + d.body : "");
  async function doMsg() {
    if (!msgDlg || !msgText.trim()) return;
    const { title, pushed, run: action } = msgDlg;
    const text = msgText;
    msgDlg = null;
    await run(title, () => action(text));
    if (pushed && !error) note = t("Verlauf geändert – zum Veröffentlichen Push ▾ → Force-Push.");
  }

  async function squash(c: Commit) {
    const parent = c.parents[0];
    try {
      const [p, d, pushed] = await Promise.all([git.show(repo, parent), git.show(repo, c.sha), git.pushed(repo, parent)]);
      msgText = fullMessage(p) + "\n\n" + fullMessage(d);
      msgDlg = {
        title: t("Commits zusammenfassen"),
        action: t("Zusammenfassen"),
        message: t("{sha} wird mit {parent} zu einem Commit.", { sha: c.sha.slice(0, 8), parent: parent.slice(0, 8) }),
        pushed,
        run: (m) => git.squash(repo, c.sha, m),
      };
    } catch (e) {
      error = String(e);
    }
  }

  async function reword(c: Commit) {
    const head = c.refs.some((r) => r === "HEAD" || r.startsWith("HEAD -> "));
    try {
      const [d, pushed] = await Promise.all([git.show(repo, c.sha), git.pushed(repo, c.sha)]);
      msgText = fullMessage(d);
      msgDlg = {
        title: t("Commit-Nachricht bearbeiten"),
        action: t("Speichern"),
        message: head ? undefined : t("{sha} und alle späteren Commits bekommen neue SHAs.", { sha: c.sha.slice(0, 8) }),
        pushed,
        run: (m) => git.reword(repo, c.sha, m),
      };
    } catch (e) {
      error = String(e);
    }
  }

  let rebaseFrom = $state<Commit | null>(null);
  async function startRebase(base: string | null, steps: RebaseStep[], pushed: boolean) {
    rebaseFrom = null;
    await run("Rebase", () => git.rewrite(repo, base, steps));
    if (pushed && !error) note = t("Verlauf geändert – zum Veröffentlichen Push ▾ → Force-Push.");
  }

  function copySha(sha: string) {
    navigator.clipboard?.writeText(sha);
  }

  function reset(sha: string, mode: ResetMode) {
    // Auch soft/mixed schreibt den Branch um und liegt im Menue direkt neben Revert.
    const [title, message, label, tone]: [string, string, string, Tone] =
      mode === "hard"
        ? [t("Hart zurücksetzen"), t("HEAD hart auf {sha} zurücksetzen? Nicht committete Änderungen gehen verloren.", { sha: sha.slice(0, 8) }), t("Hart zurücksetzen"), "destructive"]
        : [t("Zurücksetzen ({mode})", { mode }), t("Branch auf {sha} zurücksetzen? Die Änderungen bleiben erhalten.", { sha: sha.slice(0, 8) }), t("Zurücksetzen"), "default"];
    askConfirm(title, message, label, tone, async () => {
      await git.reset(repo, sha, mode);
    });
  }
</script>

{#snippet refBadge(b: { label: string; kind: string })}
  <Badge
    variant="outline"
    class="max-w-full text-meta {b.kind === 'head'
      ? 'text-primary border-primary/50 font-semibold'
      : b.kind === 'tag'
        ? 'text-warning border-warning/40'
        : b.kind === 'remote'
          ? 'text-muted-foreground'
          : ''}"
  >
    <span class="truncate">{b.label}</span>
  </Badge>
{/snippet}

{#snippet commitRow(c: Commit, row: GraphRow | null)}
  {@const badges = refBadges(c.refs)}
  <ContextMenu.Root>
    <!-- Auswahl zeigt bg-accent, ein Fokusrahmen waere doppelt -->
    <ContextMenu.Trigger class="outline-none">
      <Row
        id="commit-{c.sha}"
        tabindex={-1}
        role="option"
        aria-selected={selected === c.sha}
        selected={selected === c.sha}
        class="h-[26px] gap-2 py-0 outline-none"
        onclick={() => select(c.sha)}
      >
        {#if row}
          <svg width={shownLanes * LANE_W} height={ROW_H} class="shrink-0">
            {#each row.edges.filter((e) => e.from < shownLanes && e.to < shownLanes) as e (e.from + "-" + e.to + "-" + e.kind)}
              <line
                x1={e.from * LANE_W + LANE_W / 2}
                y1={e.kind === "out" ? ROW_H / 2 : 0}
                x2={e.to * LANE_W + LANE_W / 2}
                y2={e.kind === "in" ? ROW_H / 2 : ROW_H}
                stroke={PALETTE[e.color % PALETTE.length]}
                stroke-width="1.5"
              />
            {/each}
            <circle
              cx={Math.min(row.lane, shownLanes - 1) * LANE_W + LANE_W / 2}
              cy={ROW_H / 2}
              r="3"
              fill={PALETTE[row.color % PALETTE.length]}
            />
          </svg>
        {/if}
        {#if badges.length}
          <!-- Wird es eng, faellt das letzte Schild aus dem Bild, statt dass alle zu "m…" schrumpfen. -->
          <span class="flex min-w-0 gap-2 overflow-hidden" title={badges.map((b) => b.label).join("\n")}>
            {#each badges as b (b.label + b.kind)}{@render refBadge(b)}{/each}
          </span>
        {/if}
        <span class="min-w-16 flex-1 truncate text-meta" title={c.subject}>{c.subject}</span>
        <span
          class="grid size-4 shrink-0 place-items-center rounded-full text-[8px] font-bold text-white"
          style="background:{PALETTE[hash(c.author) % PALETTE.length]}"
          title={c.author}>{initials(c.author)}</span
        >
        <span class="text-muted-foreground hidden max-w-28 shrink-0 truncate text-meta @lg:block">{c.author}</span>
        <span class="text-muted-foreground bg-secondary/60 hidden shrink-0 rounded px-1 font-mono text-[10px] @sm:block">{c.sha.slice(0, 7)}</span>
        <span class="text-muted-foreground w-12 shrink-0 text-right font-mono text-meta whitespace-nowrap tabular-nums">{age(c.date)}</span>
      </Row>
    </ContextMenu.Trigger>
    <ContextMenu.Portal>
      <ContextMenu.Content class={cn(menuContent, "min-w-48")}>
        <ContextItem
          label={t("Branch hier erstellen")}
          onSelect={() =>
            askPrompt(t("Neuer Branch ab {sha}", { sha: c.sha.slice(0, 8) }), "feature/…", "", async (v) => {
              await git.checkout(repo, v, true, c.sha);
            })}
        />
        <ContextItem label={t("Tag erstellen …")} onSelect={() => (tagSha = c.sha)} />
        <ContextItem
          label={t("Auschecken (detached)")}
          onSelect={() =>
            askConfirm(t("Detached auschecken"), t("HEAD von {sha} lösen? Änderungen ohne Branch können verloren gehen.", { sha: c.sha.slice(0, 8) }), t("Auschecken"), "default", async () => {
              await git.checkout(repo, c.sha, false, null);
            })}
        />
        <ContextItem
          label="Cherry-Pick"
          onSelect={() =>
            ask("pick", "Cherry-Pick", t("{sha} auf den aktuellen Branch übernehmen?", { sha: c.sha.slice(0, 8) }), () =>
              run("Cherry-Pick", () => git.cherryPick(repo, c.sha)),
            )}
        />
        <ContextItem
          label="Revert"
          onSelect={() =>
            ask("pick", "Revert", t("{sha} mit einem neuen Commit rückgängig machen?", { sha: c.sha.slice(0, 8) }), () =>
              run("Revert", () => git.revert(repo, c.sha)),
            )}
        />
        <ContextMenu.Separator class={menuSeparator} />
        {@const own = !onHead || onHead.has(c.sha)}
        <ContextItem label={t("Nachricht bearbeiten …")} disabled={!own} onSelect={() => reword(c)} />
        {#if c.parents.length === 1}
          <ContextItem label={t("Mit Vorgänger zusammenfassen …")} disabled={!own} onSelect={() => squash(c)} />
        {/if}
        <ContextItem
          label={t("Aktuellen Branch hierauf rebasen")}
          onSelect={() =>
            ask("rebase", t("Rebasen"), t("Aktuellen Branch auf {sha} rebasen?", { sha: c.sha.slice(0, 8) }), () =>
              run("Rebase", () => git.rebase(repo, c.sha)),
            )}
        />
        {#if c.parents.length <= 1}
          <ContextItem label={t("Interaktiv ab hier …")} disabled={!own} onSelect={() => (rebaseFrom = c)} />
        {/if}
        <ContextMenu.Separator class={menuSeparator} />
        <ContextItem label="Reset: soft" onSelect={() => reset(c.sha, "soft")} />
        <ContextItem label="Reset: mixed" onSelect={() => reset(c.sha, "mixed")} />
        <ContextItem label="Reset: hard" onSelect={() => reset(c.sha, "hard")} destructive />
        <ContextItem label={t("SHA kopieren")} onSelect={() => copySha(c.sha)} />
        {@const tickets = findLinks(c.subject, links).slice(0, 3)}
        {#if tickets.length}
          <ContextMenu.Separator class={menuSeparator} />
          {#each tickets as tk (tk.start)}
            <ContextItem label={t("{ticket} öffnen", { ticket: c.subject.slice(tk.start, tk.end) })} onSelect={() => forge.openUrl(tk.url).catch((e) => (error = String(e)))} />
          {/each}
        {/if}
        {#if oncommand && cmds.length}
          <ContextMenu.Separator class={menuSeparator} />
          {#each cmds as g (g.name)}
            <ContextItem label={g.name} onSelect={() => oncommand(g, { SHA: c.sha })} />
          {/each}
        {/if}
      </ContextMenu.Content>
    </ContextMenu.Portal>
  </ContextMenu.Root>
{/snippet}

<div data-ui="git.history" class="flex h-full min-h-0 flex-col text-ui">
  <div class="flex items-center gap-2 px-2 py-1.5">
    <SearchIcon class="text-muted-foreground size-3.5 shrink-0" />
    <Input
      bind:value={query}
      placeholder={t("Verlauf durchsuchen · SHA + Enter springt")}
      density="sm"
      class="rounded-full"
      onkeydown={(e: KeyboardEvent) => {
        const q = query.trim();
        // Search only filters loaded pages; Enter on a SHA also finds older commits. ^{commit} peels tags.
        if (e.key === "Enter" && /^[0-9a-f]{4,64}$/i.test(q)) {
          query = "";
          jump(q + "^{commit}");
        }
      }}
    />
  </div>

  <Notice bind:text={error} />
  {#if !error}<Notice bind:text={note} kind="note" />{/if}

  <!-- min-h-20: die Liste bleibt sichtbar, auch wenn die gespeicherte Detailhoehe nicht mehr ins Fenster passt -->
  <div class="flex min-h-20 flex-1 flex-col overflow-hidden">
    <!-- Liste selbst ist fokussierbar: Pfeiltasten wechseln den Commit statt zu scrollen -->
    <div
      bind:this={list}
      bind:clientHeight={viewH}
      bind:clientWidth={viewW}
      onscroll={onScroll}
      onkeydown={onListKey}
      tabindex="0"
      role="listbox"
      aria-label="Commits"
      class="@container min-h-0 flex-1 overflow-y-auto"
    >
      {#if filtered}
        {#each filtered as c (c.sha)}
          {@render commitRow(c, null)}
        {/each}
        {#if loading}
          <p class="text-muted-foreground px-2 py-2 text-center text-meta">{t("Durchsucht {n} Commits …", { n: skip })}</p>
        {:else if !done}
          <TextButton
            size="sm"
            block
            onclick={() => ((searchUntil = skip + SEARCH_STEP), loadMore())}
          >
            {filtered.length ? "" : t("Keine Treffer.") + " "}{t("Nur die letzten {n} Commits durchsucht – weiter suchen", { n: skip })}
          </TextButton>
        {:else if filtered.length === 0}
          <p class="text-muted-foreground px-2 py-4 text-center text-meta">{t("Keine Treffer.")}</p>
        {/if}
      {:else}
        <div class="relative" style="height:{commits.length * ROW_H}px">
          {#each slice as c, i (c.sha)}
            <div class="absolute inset-x-0" style="top:{(first + i) * ROW_H}px">
              {@render commitRow(c, rows[first + i])}
            </div>
          {/each}
        </div>
        {#if loading}
          <p class="text-muted-foreground px-2 py-2 text-center text-meta">{t("Lädt …")}</p>
        {:else if done && !commits.length}
          <p class="text-muted-foreground px-2 py-4 text-center text-meta">{t("Noch keine Commits.")}</p>
        {/if}
      {/if}
    </div>
  </div>

  <Splitter bind:size={detailH} axis="y" min={80} invert key="git.detail" />
  <!-- max-height: gespeicherte Hoehe aus einem grossen Fenster darf die Liste nicht auf drei Zeilen druecken -->
  <!-- At most 40 %: with 50 % a 600 px window showed only six commits above the details. -->
  <div class="border-border min-h-0 overflow-y-auto border-t" style="height:{detailH}px; max-height:max(80px, 40%)">
    {#if detailLoading}
      <p class="text-muted-foreground px-2 py-2 text-meta">{t("Lädt …")}</p>
    {:else if detailError}
      <p class="text-destructive px-2 py-2 text-meta">{detailError}</p>
    {:else if detail}
      <div class="space-y-1 px-3 pt-2 pb-1.5">
        <p class="truncate text-ui font-medium" title={detail.commit.subject}><LinkedText text={detail.commit.subject} links={subjectLinks} /></p>
        <div class="text-muted-foreground flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-meta">
          <TextButton class="font-mono" title={t("SHA kopieren")} onclick={() => copySha(detail!.commit.sha)}
            >{detail.commit.sha.slice(0, 8)}<CopyIcon class="size-2.5" /></TextButton
          >
          <span>·</span><span title={detail.commit.email}>{detail.commit.author}</span>
          <span>·</span><span title={new Date(detail.commit.date).toLocaleString(LOCALE)}>{age(detail.commit.date)}</span>
          {#if detail.commit.parents.length}
            <span>·</span><span>{t("Eltern")}</span>
            {#each detail.commit.parents as p (p)}
              <TextButton tone="link" underline class="font-mono" onclick={() => select(p)}>{p.slice(0, 8)}</TextButton>
            {/each}
          {/if}
          <span class="ml-auto font-mono tabular-nums">
            {files.length === 1 ? t("1 Datei") : t("{n} Dateien", { n: files.length })}
            {#if total.a}<span class="text-success">+{total.a}</span>{/if}
            {#if total.d}<span class="text-destructive">−{total.d}</span>{/if}
          </span>
        </div>
        {#if detail.body}
          <!-- Not inside a button: the body can hold links. -->
          <div bind:this={bodyEl} class="text-muted-foreground text-meta whitespace-pre-wrap {full ? '' : 'line-clamp-2'}"><LinkedText text={detail.body} links={bodyLinks} /></div>
          {#if full || clamped}
            <TextButton size="sm" underline onclick={() => (full = !full)}>{full ? t("Weniger") : t("Mehr")}</TextButton>
          {/if}
        {/if}
      </div>
      {#if files.length}
        <div class="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-1.5 px-3 pb-3">
          {#each files as f, i (i)}
            {@const st = stats[i]}
            {@const ic = fileIcon(f.newPath)}
            {@const [label, tone] = STATUS[f.status]}
            <Row
              variant="card"
              density="roomy"
              title={f.oldPath !== f.newPath ? `${f.oldPath} → ${f.newPath}` : f.newPath}
              onclick={() => (shown = i)}
            >
              <span class="flex min-w-0 items-center gap-1.5">
                <ic.icon class="size-3.5 shrink-0 {ic.tint}" />
                <span class="min-w-0 flex-1 truncate text-meta font-medium">{base(f.newPath)}</span>
                <span class="shrink-0 font-mono text-meta font-semibold {tone}">{label}</span>
              </span>
              <span class="flex min-w-0 items-center gap-2 pl-5 text-meta">
                <span class="text-muted-foreground min-w-0 flex-1 truncate">{dirname(f.newPath)}</span>
                {#if f.binary}<span class="text-muted-foreground shrink-0">{t("binär")}</span>
                {:else}<span class="shrink-0 font-mono tabular-nums"
                    >{#if st.a}<span class="text-success">+{st.a}</span>{/if}
                    {#if st.d}<span class="text-destructive">−{st.d}</span>{/if}</span
                  >{/if}
              </span>
            </Row>
          {/each}
        </div>
      {/if}
    {:else}
      <p class="text-muted-foreground px-2 py-4 text-center text-meta">{t("Commit wählen.")}</p>
    {/if}
  </div>
</div>

<ConfirmDialog
  open={confirm !== null}
  title={confirm?.title ?? ""}
  message={confirm?.message}
  action={confirm?.label ?? ""}
  tone={confirm?.tone}
  onconfirm={doConfirm}
  oncancel={() => (confirm = null)}
/>

<ConfirmDialog
  open={msgDlg !== null}
  title={msgDlg?.title ?? ""}
  message={msgDlg?.pushed ? PUSHED : msgDlg?.message}
  action={msgDlg?.action ?? ""}
  tone={msgDlg?.pushed ? "destructive" : "default"}
  wide
  disabled={!msgText.trim()}
  onconfirm={doMsg}
  oncancel={() => (msgDlg = null)}
>
  <Textarea bind:value={msgText} density="sm" class="h-32 field-sizing-fixed font-mono" spellcheck={true} aria-label={t("Commit-Nachricht")} />
</ConfirmDialog>

<RebaseDialog {repo} from={rebaseFrom} onclose={() => (rebaseFrom = null)} onstart={startRebase} />

<TagDialog target={tagSha?.slice(0, 8) ?? null} onsubmit={doTag} oncancel={() => (tagSha = null)} />

<PromptDialog
  open={prompt !== null}
  title={prompt?.title ?? ""}
  bind:value={promptValue}
  placeholder={prompt?.placeholder}
  action={t("Anlegen")}
  mono
  onsubmit={doPrompt}
  oncancel={() => (prompt = null)}
/>

<DiffDialog
  diff={cur && fileDiff(cur)}
  title={cur ? base(cur.newPath) : ""}
  onclose={() => (shown = null)}
  {repo}
  rev={detail?.commit.sha}
  onopen={onedit}
  step={files.length > 1 ? (d) => (shown = (shown! + d + files.length) % files.length) : undefined}
>
  {#if cur && shown !== null}
    {@const [label, tone] = STATUS[cur.status]}
    <span class="shrink-0 font-mono text-ui font-semibold {tone}">{label}</span>
    <span class="shrink-0 font-mono text-ui tabular-nums">
      {#if stats[shown].a}<span class="text-success">+{stats[shown].a}</span>{/if}
      {#if stats[shown].d}<span class="text-destructive">−{stats[shown].d}</span>{/if}
    </span>
    <span class="text-muted-foreground shrink-0 text-ui font-normal tabular-nums">{shown + 1} / {files.length}</span>
  {/if}
  {#if reviewCount(repo)}
    <Button size="xs" class="shrink-0" onclick={() => sendReview(repo)}>{t("Review an Claude ({n})", { n: reviewCount(repo) })}</Button>
  {/if}
</DiffDialog>
