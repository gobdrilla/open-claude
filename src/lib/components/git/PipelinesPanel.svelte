<script lang="ts">
  import { LOCALE, t } from "$lib/i18n";
  import Notice from "$lib/components/Notice.svelte";
  import { IconButton, RefreshButton, Segmented, TextButton } from "$lib/atelier-ui";
  import { age } from "$lib/utils";
  import { confirm } from "$lib/confirm.svelte";
  import { remoteHost } from "$lib/gitstore.logic";
  import { git, forge, type ForgeKind, type Job, type Run, type RunAction, type RunStatus } from "$lib/git";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import CircleXIcon from "@lucide/svelte/icons/circle-x";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import CircleDashedIcon from "@lucide/svelte/icons/circle-dashed";
  import CircleSlashIcon from "@lucide/svelte/icons/circle-slash";
  import CircleMinusIcon from "@lucide/svelte/icons/circle-minus";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import ListRestartIcon from "@lucide/svelte/icons/list-restart";
  import PlayIcon from "@lucide/svelte/icons/play";
  import RotateCcwIcon from "@lucide/svelte/icons/rotate-ccw";
  import SquareIcon from "@lucide/svelte/icons/square";

  let {
    repo,
    refreshKey,
    visible,
    kind = $bindable(null),
  }: { repo: string; refreshKey: number; visible: boolean; kind?: ForgeKind | null } = $props();

  const PAGE = 30;
  const POLL_MS = 10_000;
  const ICON = {
    success: [CircleCheckIcon, "text-success", t("Erfolgreich")],
    failure: [CircleXIcon, "text-destructive", t("Fehlgeschlagen")],
    running: [LoaderCircleIcon, "animate-spin text-warning", t("Läuft")],
    queued: [CircleDashedIcon, "text-muted-foreground", t("Wartet")],
    cancelled: [CircleSlashIcon, "text-muted-foreground opacity-60", t("Abgebrochen")],
    skipped: [CircleMinusIcon, "text-muted-foreground opacity-60", t("Übersprungen")],
  } as const;

  let originUrl = $state<string | null>(null);
  let branch = $state<string | null>(null);
  let onlyBranch = $state(false);
  let noAccount = $state(false);
  let runs = $state<Run[]>([]);
  let page = $state(0);
  let done = $state(false);
  let loading = $state(true);
  let error = $state("");
  let open = $state<Record<number, boolean>>({});
  let jobs = $state<Record<number, Job[]>>({});
  let jobErr = $state<Record<number, string>>({});

  // gen verwirft Antworten, die ein reload() ueberholt hat; busy verhindert ueberlappende Requests.
  let gen = 0;
  let busy = false;

  const filter = () => (onlyBranch && branch ? branch : "");
  const active = $derived(runs.some((r) => r.status === "queued" || r.status === "running"));

  function duration(s: number | null) {
    if (s == null) return "";
    const pad = (n: number) => String(n).padStart(2, "0");
    return s < 3600 ? `${Math.floor(s / 60)}:${pad(s % 60)}` : `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))} h`;
  }

  const ago = (iso: string) => {
    const a = age(iso);
    // Digit test instead of comparing with "jetzt": stays right whether age() is translated or not.
    return /^\d/.test(a) ? t("vor {age}", { age: a }) : a;
  };

  async function reload() {
    const g = ++gen;
    busy = true;
    loading = true;
    error = "";
    noAccount = false;
    runs = [];
    page = 0;
    done = false;
    open = {};
    jobs = {};
    jobErr = {};
    try {
      const [remotes, status] = await Promise.all([git.remotes(repo), git.status(repo)]);
      if (g !== gen) return;
      originUrl = remotes.find((r) => r.name === "origin")?.url ?? null;
      branch = status.branch;
      if (!originUrl) return;
      await fetchPage(g);
    } catch (e) {
      if (g === gen) error = String(e);
    } finally {
      if (g === gen) {
        loading = false;
        busy = false;
      }
    }
  }

  async function fetchPage(g: number) {
    const res = await forge.runs(repo, originUrl!, filter(), page + 1);
    if (g !== gen) return;
    if (!res) {
      noAccount = true;
      return;
    }
    kind = res.kind;
    // Zwischen zwei Seiten neu gestartete Runs verschieben die Seiten: Dubletten weglassen.
    const seen = new Set(runs.map((r) => r.id));
    runs = [...runs, ...res.items.filter((r) => !seen.has(r.id))];
    page++;
    done = res.items.length < PAGE;
  }

  async function loadMore() {
    if (busy || done) return;
    const g = gen;
    busy = loading = true;
    try {
      await fetchPage(g);
    } catch (e) {
      if (g === gen) error = String(e);
    } finally {
      if (g === gen) busy = loading = false;
    }
  }

  async function loadJobs(id: number, g = gen) {
    try {
      const list = await forge.jobs(repo, originUrl!, id);
      if (g !== gen) return;
      jobs[id] = list;
      delete jobErr[id];
    } catch (e) {
      if (g === gen) jobErr[id] = String(e);
    }
  }

  const pending = (s: RunStatus) => s === "queued" || s === "running";
  let acting = $state<string | null>(null);

  /** Neustart/Abbruch; danach Liste und Jobs des Runs frisch holen. */
  async function act(runId: number, id: number, job: boolean, action: RunAction) {
    if (!originUrl || acting) return;
    acting = `${job}:${id}`;
    error = "";
    try {
      await forge.runAction(repo, originUrl, id, job, action);
      await poll();
      if (open[runId]) await loadJobs(runId);
    } catch (e) {
      error = String(e);
    } finally {
      acting = null;
    }
  }

  async function cancel(runId: number, id: number, job: boolean) {
    const [title, action] = job ? [t("Job abbrechen?"), t("Job abbrechen")] : [t("Pipeline abbrechen?"), t("Pipeline abbrechen")];
    if (await confirm(t("Was gerade läuft, wird gestoppt, auch ein laufendes Deployment."), action, title, { cancel: t("Zurück") })) await act(runId, id, job, "cancel");
  }

  function toggle(r: Run) {
    open[r.id] = !open[r.id];
    if (open[r.id] && !jobs[r.id]) loadJobs(r.id);
  }

  // Erste Seite frisch holen, aeltere geladene Runs dahinter behalten; aufgeklappte Jobs mit.
  async function poll() {
    if (busy || !originUrl) return;
    const g = gen;
    busy = true;
    try {
      const [res] = await Promise.all([
        forge.runs(repo, originUrl, filter(), 1),
        ...Object.keys(open).filter((id) => open[+id]).map((id) => loadJobs(+id, g)),
      ]);
      if (g !== gen || !res) return;
      const ids = new Set(res.items.map((r) => r.id));
      const last = res.items.at(-1)?.created_at ?? "";
      runs =
        res.items.length < PAGE
          ? res.items
          : [...res.items, ...runs.filter((r) => !ids.has(r.id) && r.created_at <= last)];
    } catch (e) {
      if (g === gen) error = String(e);
    } finally {
      if (g === gen) busy = false;
    }
  }

  $effect(() => {
    repo;
    refreshKey;
    onlyBranch;
    reload();
  });

  $effect(() => {
    if (!visible || !active) return;
    const t = setInterval(poll, POLL_MS);
    return () => clearInterval(t);
  });

  const label = $derived(kind === "gitlab" ? "Pipelines" : "Actions");
</script>

{#snippet statusIcon(s: RunStatus)}
  {@const [Icon, cls, text] = ICON[s]}
  <span class="shrink-0" title={text}><Icon class="size-3.5 {cls}" aria-label={text} /></span>
{/snippet}

{#snippet action(title: string, onclick: () => void, Icon: typeof RotateCcwIcon, busyKey: string)}
  <IconButton
    label={title}
    disabled={!!acting}
    onclick={(e) => {
      e.stopPropagation();
      onclick();
    }}
  >
    <Icon class="size-3 {acting === busyKey ? 'animate-pulse' : ''}" />
  </IconButton>
{/snippet}

{#snippet browser(url: string)}
  <IconButton
    label={t("Im Browser öffnen")}
    onclick={(e) => {
      e.stopPropagation();
      forge.openUrl(url).catch((err) => (error = String(err)));
    }}
  >
    <ExternalLinkIcon class="size-3" />
  </IconButton>
{/snippet}

<div data-ui="git.pipelines" class="flex h-full min-h-0 flex-col text-ui">
  <div class="border-border flex items-center gap-2 border-b px-2 py-1.5">
    <!-- Ohne ausgecheckten Branch filtert "Aktueller Branch" nichts (filter()), darum dann "Alle" markiert -->
    <Segmented
      value={onlyBranch && !!branch}
      options={[
        [t("Alle Branches"), false],
        [t("Aktueller Branch"), true, branch ?? t("Kein Branch ausgecheckt")],
      ]}
      onchange={(v) => (onlyBranch = v)}
    />
    <span class="text-muted-foreground min-w-0 flex-1 truncate text-meta">
      {kind ? label : ""}{active && visible ? t(" · aktualisiert alle 10 s") : ""}
    </span>
    <RefreshButton {loading} onclick={reload} />
  </div>

  <Notice bind:text={error} />

  <div class="min-h-0 flex-1 overflow-y-auto">
    {#if !loading && !originUrl && !error}
      <p class="text-muted-foreground px-2 py-4 text-center text-meta">{t("Kein Remote „origin“.")}</p>
    {:else if noAccount && originUrl}
      <p class="text-muted-foreground px-2 py-4 text-center text-meta">
        {remoteHost(originUrl) ? t("Kein GitHub-/GitLab-Konto für {host} – unter Git-Konten anmelden.", { host: remoteHost(originUrl) }) : t("Das Remote origin liegt nicht auf GitHub oder GitLab.")}
      </p>
    {:else}
      {#each runs as r (r.id)}
        <div
          role="button"
          tabindex="0"
          class="hover:bg-accent flex w-full cursor-pointer items-center gap-2 px-2 py-1 text-left"
          onclick={() => toggle(r)}
          onkeydown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle(r))}
        >
          <ChevronRightIcon class="text-muted-foreground size-3 shrink-0 transition-transform {open[r.id] ? 'rotate-90' : ''}" />
          {@render statusIcon(r.status)}
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2">
              <span class="shrink-0 font-medium">{r.name}</span>
              <span class="min-w-0 truncate text-meta" title={r.title}>{r.title}</span>
            </div>
            <div class="text-muted-foreground flex gap-2 truncate text-meta">
              <span class="truncate" title={r.branch}>{r.branch}</span>
              <span>{r.event}</span>
              <span class="font-mono">{r.sha.slice(0, 7)}</span>
            </div>
          </div>
          <span class="text-muted-foreground shrink-0 text-right text-meta tabular-nums" title={new Date(r.created_at).toLocaleString(LOCALE)}>
            {r.duration_s != null ? t("Dauer {time}", { time: duration(r.duration_s) }) + " · " : ""}{ago(r.created_at)}
          </span>
          <!-- Fixed width for up to three icons, so the time column stays aligned when a row has an extra action. -->
          <span class="flex w-19 shrink-0 justify-end gap-2">
            {#if pending(r.status)}
              {@render action(t("Pipeline abbrechen"), () => cancel(r.id, r.id, false), SquareIcon, `false:${r.id}`)}
            {:else}
              {#if kind === "github"}
                {@render action(t("Alle Jobs neu starten"), () => act(r.id, r.id, false, "rerun"), RotateCcwIcon, `false:${r.id}`)}
              {/if}
              {#if r.status === "failure" || r.status === "cancelled"}
                {@render action(t("Fehlgeschlagene Jobs neu starten"), () => act(r.id, r.id, false, "rerun_failed"), ListRestartIcon, `false:${r.id}`)}
              {/if}
            {/if}
            {@render browser(r.web_url)}
          </span>
        </div>
        {#if open[r.id]}
          <div class="border-border ml-5 border-l py-0.5">
            {#if jobErr[r.id]}
              <p class="text-destructive px-2 py-1 text-meta">{jobErr[r.id]}</p>
            {/if}
            {#if jobs[r.id]}
              {#each jobs[r.id] as j (j.id)}
                <div class="flex items-center gap-2 px-2 py-0.5">
                  {@render statusIcon(j.status)}
                  {#if j.stage}<span class="text-muted-foreground shrink-0 text-meta">{j.stage}</span>{/if}
                  <span class="min-w-0 flex-1 truncate text-meta" title={j.name}>{j.name}</span>
                  <span class="text-muted-foreground shrink-0 text-meta tabular-nums">{#if j.duration_s != null}{t("Dauer {time}", { time: duration(j.duration_s) })}{/if}</span>
                  {#if pending(j.status)}
                    {#if kind === "gitlab"}
                      {@render action(t("Job abbrechen"), () => cancel(r.id, j.id, true), SquareIcon, `true:${j.id}`)}
                    {/if}
                  {:else if j.manual}
                    {@render action(t("Job starten"), () => act(r.id, j.id, true, "play"), PlayIcon, `true:${j.id}`)}
                  {:else if j.status !== "skipped"}
                    {@render action(t("Job neu starten"), () => act(r.id, j.id, true, "rerun"), RotateCcwIcon, `true:${j.id}`)}
                  {/if}
                  {@render browser(j.web_url)}
                </div>
              {:else}
                <p class="text-muted-foreground px-2 py-1 text-meta">{t("Keine Jobs.")}</p>
              {/each}
            {:else if !jobErr[r.id]}
              <p class="text-muted-foreground px-2 py-1 text-meta">{t("Lädt …")}</p>
            {/if}
          </div>
        {/if}
      {/each}
      {#if loading}
        <p class="text-muted-foreground px-2 py-2 text-center text-meta">{t("Lädt …")}</p>
      {:else if !done && runs.length}
        <TextButton size="sm" block onclick={loadMore}>{t("Mehr laden")}</TextButton>
      {:else if !runs.length && !error}
        <p class="text-muted-foreground px-2 py-4 text-center text-meta">{t("Keine {label}.", { label })}</p>
      {/if}
    {/if}
  </div>
</div>
