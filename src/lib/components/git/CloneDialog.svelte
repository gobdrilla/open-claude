<script lang="ts">
  import { invoke } from "@tauri-apps/api/core";
  import { t } from "$lib/i18n";
  import { age } from "$lib/utils";
  import { Badge, Button, Dialog, FolderField, Input, Row, Segmented, TextButton } from "$lib/atelier-ui";
  import { untrack } from "svelte";
  import { listen } from "@tauri-apps/api/event";
  import { forge, accountId, type Account, type RemoteRepo, type CloneProgress } from "$lib/git";
  import { fuzzy } from "$lib/fuzzy";
  import SearchIcon from "@lucide/svelte/icons/search";
  import StarIcon from "@lucide/svelte/icons/star";
  import LockIcon from "@lucide/svelte/icons/lock";
  import GitForkIcon from "@lucide/svelte/icons/git-fork";
  import ArchiveIcon from "@lucide/svelte/icons/archive";
  import CheckIcon from "@lucide/svelte/icons/check";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";

  let {
    open = $bindable(false),
    accounts,
    root,
    existing,
    onclone,
    onaccounts,
  }: {
    open: boolean;
    accounts: Account[];
    root: string;
    existing: string[];
    onclone: (path: string) => void;
    onaccounts: () => void;
  } = $props();

  let mode = $state<"browse" | "url">("browse");
  let account = $state<Account | null>(null);
  let query = $state("");
  let own = $state<RemoteRepo[]>([]);
  let page = $state(1);
  const PER_PAGE = 50; // wie forge.rs
  let ownDone = $state(false); // letzte Seite war nicht voll: kein "Mehr laden"
  let searched = $state<RemoteRepo[] | null>(null); // null = noch keine Fernsuche
  let loading = $state(false);
  let error = $state("");

  let selected = $state<RemoteRepo | null>(null);
  let url = $state("");
  let protocol = $state<"https" | "ssh">("https");
  let dest = $state("");
  let destTouched = $state(false); // sobald der Nutzer den Zielordner selbst aendert, nicht mehr automatisch mitfuehren

  let cloneId = $state("");
  let progress = $state<CloneProgress | null>(null);
  let cloning = $state(false);

  const existingNames = $derived(
    new Set(existing.map((p) => p.replace(/\\/g, "/").split("/").pop()?.toLowerCase())),
  );

  function nameFromUrl(u: string): string {
    return (
      u
        .trim()
        .replace(/\.git$/, "")
        .replace(/\/$/, "")
        .split(/[\\/:]/)
        .pop() ?? ""
    );
  }

  // Zielordner nachfuehren, solange der Nutzer ihn nicht selbst angefasst hat.
  $effect(() => {
    if (destTouched) return;
    const name = mode === "url" ? nameFromUrl(url) : (selected?.name ?? "");
    dest = name ? `${root}${root.includes("\\") ? "\\" : "/"}${name}` : "";
  });

  // Preselect the first account with a token on open (or once one was added) and list its repos right away.
  // Without any token the first account, so its error says what to do.
  let picking = false;
  $effect(() => {
    if (!open || account || mode !== "browse" || !accounts.length || picking) return;
    picking = true;
    untrack(async () => {
      const list = accounts;
      let usable = list[0];
      for (const a of list) {
        if (await forge.hasToken(a.kind, a.host, a.user).catch(() => false)) {
          usable = a;
          break;
        }
      }
      picking = false;
      if (open && !account && mode === "browse") selectAccount(usable);
    });
  });

  async function selectAccount(a: Account) {
    account = a;
    mode = "browse";
    selected = null;
    own = [];
    searched = null;
    query = "";
    page = 1;
    ownDone = false;
    error = "";
    await loadOwn(1);
  }

  async function loadOwn(pg: number) {
    const a = account;
    if (!a) return;
    loading = true;
    error = "";
    try {
      const more = await forge.repos(a.kind, a.host, a.user, "", pg);
      if (account !== a) return; // inzwischen anderes Konto gewaehlt
      own = pg === 1 ? more : [...own, ...more];
      page = pg;
      ownDone = more.length < PER_PAGE;
    } catch (e) {
      if (account === a) error = String(e);
    } finally {
      if (account === a) loading = false;
    }
  }

  async function searchRemote() {
    const [a, q] = [account, query.trim()];
    if (!a || !q) {
      searched = null;
      return;
    }
    // Wie loadOwn: Antwort zu altem Konto oder alter Suche verwerfen.
    const stale = () => account !== a || query.trim() !== q;
    loading = true;
    error = "";
    try {
      const res = await forge.repos(a.kind, a.host, a.user, q, 1);
      if (!stale()) searched = res;
    } catch (e) {
      if (!stale()) error = String(e);
    }
    if (account === a) loading = false;
  }

  const localHits = $derived.by(() => {
    const q = query.trim();
    if (!q) return own;
    return own
      .map((r) => ({ r, m: fuzzy(r.full_name, q) }))
      .filter((x): x is { r: RemoteRepo; m: NonNullable<ReturnType<typeof fuzzy>> } => x.m !== null)
      .sort((a, b) => b.m.score - a.m.score)
      .map((x) => x.r);
  });

  const results = $derived(searched ?? localHits);

  function pick(r: RemoteRepo) {
    selected = r;
    destTouched = false;
  }

  async function browseDest() {
    const picked = await invoke<string | null>("pick_path", { directory: true, title: t("Zielordner wählen"), defaultPath: dest || root });
    if (typeof picked !== "string") return;
    dest = picked;
    destTouched = true;
  }

  async function doClone() {
    const cloneUrl = mode === "url" ? url.trim() : protocol === "https" ? selected?.clone_http : selected?.clone_ssh;
    if (!cloneUrl || !dest.trim()) return;

    cloning = true;
    error = "";
    progress = null;
    cloneId = crypto.randomUUID();
    const id = mode === "browse" && account ? accountId(account) : null;
    const unlisten = await listen<CloneProgress>(`clone:${cloneId}`, (e) => (progress = e.payload));
    try {
      const path = await forge.clone(cloneId, cloneUrl, dest.trim(), id);
      // Konto fuers Repo merken, bevor onclone es oeffnet (sonst zeigt GitView noch das alte);
      // scheitert das, bleibt der Dialog mit der Meldung offen, der Clone steht trotzdem.
      const failed = id && (await forge.setRepoAccount(path, id).then(() => "", String));
      onclone(path);
      if (failed) {
        error = t("Geklont, aber Konto nicht gesetzt: {error}", { error: failed });
        selected = null;
        progress = null;
        return;
      }
      open = false;
      reset();
    } catch (e) {
      error = String(e);
      progress = null; // die letzte Zeile steht sonst doppelt da
    } finally {
      unlisten();
      cloning = false;
    }
  }

  function reset() {
    mode = "browse";
    account = null;
    query = "";
    own = [];
    searched = null;
    selected = null;
    url = "";
    dest = "";
    destTouched = false;
    progress = null;
    error = "";
  }
</script>

<Dialog.Root bind:open>
  <!-- Fixed height with a repo list: growing from "Lade…" to the full list moved the centred dialog up. -->
  <Dialog.Content class="flex {mode !== 'url' && account ? 'h-[min(85vh,640px)]' : 'max-h-[85vh]'} flex-col sm:max-w-3xl">
    <Dialog.Header>
      <Dialog.Title>{t("Repository klonen")}</Dialog.Title>
      <Dialog.Description>{t("Von GitHub/GitLab suchen oder eine Git-URL einfügen.")}</Dialog.Description>
    </Dialog.Header>

    <div class="flex flex-wrap items-center gap-1.5">
      {#each accounts as a (a.kind + a.host + a.user)}
        <Button
          variant="toggle"
          size="sm"
          aria-pressed={mode === "browse" && account === a}
          onclick={() => selectAccount(a)}
        >
          {a.user}<span class="ml-1 font-mono text-meta opacity-70">@{a.host}</span>
        </Button>
      {/each}
      <!-- Kurz, damit "URL einfügen" mit zwei Konten noch in derselben Zeile steht -->
      <Button variant="outline" size="sm" title={t("Konto hinzufügen")} onclick={onaccounts}>{t("+ Konto")}</Button>
      <span class="flex-1"></span>
      <Button
        variant="toggle"
        size="sm"
        aria-pressed={mode === "url"}
        onclick={() => {
          mode = "url";
          selected = null;
        }}>{t("URL einfügen")}</Button
      >
    </div>

    {#if mode === "url"}
      <Input bind:value={url} placeholder={t("https://… oder git@…")} density="sm" class="font-mono" />
    {:else if !account}
      <p class="text-muted-foreground px-1 py-6 text-center text-body">
        {accounts.length ? t("Konto oben wählen.") : t("Noch kein Konto verbunden.")}
      </p>
    {:else}
      <div class="flex items-center gap-1.5">
        <div class="relative flex-1">
          <SearchIcon class="text-muted-foreground absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
          <Input
            bind:value={query}
            placeholder={t("Eigene Repos filtern…")}
            density="sm" class="pl-7"
            onkeydown={(e) => e.key === "Enter" && searchRemote()}
            oninput={() => (searched = null)}
          />
        </div>
        <Button variant="outline" size="sm" disabled={!query.trim() || loading} onclick={searchRemote}
          >{t("Überall suchen")}</Button
        >
      </div>

      <div class="border-border min-h-0 flex-1 overflow-y-auto rounded border">
        {#if loading && !results.length}
          <p class="text-muted-foreground px-3 py-6 text-center text-ui">{t("Lade…")}</p>
        {:else if error && !results.length}
          <!-- Fehler statt "Keine Treffer.", z. B. Konto ohne Token: direkt zu den Konten -->
          <div class="flex flex-col items-center gap-2 px-3 py-6 text-center">
            <p class="text-destructive text-ui whitespace-pre-wrap">{error}</p>
            <Button variant="outline" size="sm" onclick={onaccounts}>{t("Konten verwalten …")}</Button>
          </div>
        {:else if !results.length}
          <p class="text-muted-foreground px-3 py-6 text-center text-ui">{t("Keine Treffer.")}</p>
        {:else}
          {#each results as r (r.full_name)}
            {@const isExisting = existingNames.has(r.name.toLowerCase())}
            <Row
              flush
              density="roomy"
              selected={selected === r}
              class="border-border gap-2 border-b last:border-0"
              onclick={() => pick(r)}
            >
              <div class="min-w-0 flex-1">
                <div class="truncate text-ui font-medium">{r.full_name}</div>
                {#if r.description}
                  <div class="text-muted-foreground truncate text-meta">{r.description}</div>
                {/if}
              </div>
              {#if r.lang}<Badge variant="outline" class="text-muted-foreground text-meta">{r.lang}</Badge>{/if}
              {#if r.stars}
                <span class="text-muted-foreground flex items-center gap-0.5 text-meta"
                  ><StarIcon class="size-3" />{r.stars}</span
                >
              {/if}
              <!-- Fixed width for up to three icons: language badges line up whether a repo is a fork or not. -->
              <span class="flex w-11 shrink-0 justify-end gap-1">
                {#if r.private}<LockIcon class="text-muted-foreground size-3" />{/if}
                {#if r.fork}<GitForkIcon class="text-muted-foreground size-3" />{/if}
                {#if r.archived}<ArchiveIcon class="text-muted-foreground size-3" />{/if}
              </span>
              <span class="text-muted-foreground w-12 shrink-0 text-right font-mono text-meta whitespace-nowrap tabular-nums">{age(r.updated_at)}</span>
              <!-- Feste Breite, auch ohne Badge: sonst springen Schloss und Zeit je Zeile -->
              <span class="flex w-14 shrink-0 justify-end">
                {#if isExisting}
                  <Badge variant="outline" class="text-primary gap-0.5 text-meta"><CheckIcon class="size-3" />{t("lokal")}</Badge>
                {/if}
              </span>
            </Row>
          {/each}
          {#if !searched && own.length && !loading && !ownDone}
            <TextButton size="sm" block onclick={() => loadOwn(page + 1)}
              >{t("Mehr laden…")}</TextButton
            >
          {/if}
        {/if}
      </div>

      {#if selected}
        <Segmented
          label={t("Protokoll")}
          value={protocol}
          options={[["HTTPS", "https"], ["SSH", "ssh"]] as const}
          onchange={(v) => (protocol = v)}
        />
      {/if}
    {/if}

    {#if mode === "url" || selected}
      <FolderField bind:value={dest} oninput={() => (destTouched = true)} onbrowse={browseDest} />
    {/if}

    {#if progress}
      <div class="text-muted-foreground space-y-1">
        <div class="bg-secondary h-1.5 overflow-hidden rounded">
          <div class="bg-primary h-full transition-all" style="width:{progress.percent ?? 0}%"></div>
        </div>
        <div class="truncate font-mono text-meta">{progress.line}</div>
      </div>
    {/if}
    {#if error && (mode === "url" || !account || results.length)}<p class="text-destructive text-ui whitespace-pre-wrap">{error}</p>{/if}

    <div class="flex justify-end gap-1.5">
      <Button variant="ghost" size="sm" onclick={() => (open = false)} disabled={cloning}>{t("Abbrechen")}</Button>
      <Button
        size="sm"
        class="gap-1.5"
        disabled={cloning || !dest.trim() || (mode === "url" ? !url.trim() : !selected)}
        onclick={doClone}
      >
        {#if cloning}<LoaderCircleIcon class="size-3.5 animate-spin" />{/if}
        {t("Klonen")}
      </Button>
    </div>
  </Dialog.Content>
</Dialog.Root>
