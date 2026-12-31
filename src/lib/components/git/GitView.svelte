<script lang="ts">
  import { t } from "$lib/i18n";
  import { canLeave, curOf, gitOf, refresh, run, track } from "$lib/gitstore.svelte";
  import Notice from "$lib/components/Notice.svelte";
  import { Button, Checkbox, ConfirmDialog, Dialog, DiffDialog, IconButton, PromptDialog, RefreshButton, Tabs, TextButton, menuContent, menuItem, menuSeparator, menuShortcut } from "$lib/atelier-ui";
  import { onDestroy, tick, untrack } from "svelte";
  import { DropdownMenu } from "bits-ui";
  import { invoke } from "@tauri-apps/api/core";
  import { FILES_APP, MOD, SHIFT } from "$lib/editor.logic";
  import { git, forge, accountId, type Account, type ForgeKind, type RepoAccount, type Status } from "$lib/git";
  import { gitCmds, usesFile, type GitCmd } from "$lib/gitcmds.svelte";
  import Sidebar from "./Sidebar.svelte";
  import AskDialog from "./AskDialog.svelte";
  import TagDialog from "./TagDialog.svelte";
  import ChangesPanel from "./ChangesPanel.svelte";
  import HistoryPanel from "./HistoryPanel.svelte";
  import ReleasesPanel from "./ReleasesPanel.svelte";
  import PipelinesPanel from "./PipelinesPanel.svelte";
  import UnityPanel from "$lib/components/unity/UnityPanel.svelte";
  import MergeEditor from "./MergeEditor.svelte";
  import RepoExtensionsDialog from "./RepoExtensionsDialog.svelte";
  import { active } from "$lib/extensions.svelte";
  import Splitter, { stored } from "$lib/components/Splitter.svelte";
  import GitBranchIcon from "@lucide/svelte/icons/git-branch";
  import GitBranchPlusIcon from "@lucide/svelte/icons/git-branch-plus";
  import CloudDownloadIcon from "@lucide/svelte/icons/cloud-download";
  import DownloadIcon from "@lucide/svelte/icons/download";
  import UploadIcon from "@lucide/svelte/icons/upload";
  import ArchiveIcon from "@lucide/svelte/icons/archive";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import UserIcon from "@lucide/svelte/icons/user";
  import CheckIcon from "@lucide/svelte/icons/check";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import FolderOpenIcon from "@lucide/svelte/icons/folder-open";
  import RefreshIcon from "@lucide/svelte/icons/refresh-cw";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";

  let {
    repo,
    accounts,
    onaccounts,
    unity = false,
    onedit,
    onbranch,
  }: {
    repo: string;
    accounts: Account[];
    onaccounts: () => void;
    unity?: boolean;
    onedit?: (path: string, line?: number) => void;
    /** Branch of the project (not a submodule) changed: keeps the title bar chip current. */
    onbranch?: (branch: string) => void;
  } = $props();

  const isUnity = $derived(unity);

  // Geteilter Zustand des Projekts; das {#key} der Seite haelt `repo` je Instanz fest.
  const s = gitOf(untrack(() => repo));
  const cur = $derived(curOf(s));
  const status = $derived(s.status);
  const busy = $derived(s.busy);
  // Panels see paths inside the shown submodule; the editor wants them relative to the project.
  const edit = $derived(onedit && ((p: string, line?: number) => onedit([...s.trail, p].join("/"), line)));
  /** Ebene wechseln (ins Submodul oder per Pfadleiste zurueck). */
  async function goto(next: string[]) {
    // Ein Submodul, das nach dem Verlassen der Ansicht fertig geladen ist, wechselt die Ebene nicht mehr.
    if (gone || !(await canLeave(repo))) return;
    s.conflictPath = null;
    s.status = null;
    s.trail = next;
  }

  let side = $state(stored("git.side", 240));
  // Forge-Tabs erst beim ersten Oeffnen mounten: sonst API-Calls, obwohl nie hingeschaut wird.
  let seen = $state({ releases: false, ci: false, unity: false });
  let ciKind = $state<ForgeKind | null>(null);
  $effect(() => {
    if (s.tab !== "changes" && s.tab !== "history") seen[s.tab] = true;
  });
  let outOpen = $state(false);
  let shown = $state<{ title: string; diff: string } | null>(null);
  let confirm = $state<{ title: string; message: string; label: string; run: () => Promise<unknown> } | null>(null);
  // Offen-Flag getrennt, weil PromptDialog einen String bindet
  let branchOpen = $state(false);
  let branchName = $state("");
  let jumpOpen = $state(false);
  let jumpRev = $state("");
  let tagOpen = $state(false);
  let stashOpen = $state(false);
  let stash = $state({ message: "", untracked: true });

  const conflicts = $derived(status?.files.filter((f) => f.conflict).length ?? 0);
  const STATE_LABEL = { merge: "Merge", rebase: "Rebase", "cherry-pick": "Cherry-Pick", revert: "Revert" };

  /** Sidebar und Verlauf zeigen ihre Fehler selbst; ist die Ansicht schon zu, zeigt sie der naechste Besuch. */
  const trackPanel = <T,>(label: string, action: () => Promise<T>) =>
    track(s, label, action).catch((e) => {
      if (gone) {
        s.error = String(e);
        refresh(s);
      }
      throw e;
    });

  /** Fuer den Aktualisieren-Knopf in der Kopfleiste und F5; alte Meldungen gelten dann nicht mehr. */
  const reload = () => {
    s.error = s.note = "";
    return refresh(s, true, true);
  };

  // Der gemerkte Status steht sofort da und wird im Hintergrund erneuert.
  $effect(() => {
    cur;
    // Offene Dialoge galten der vorigen Ebene (Submodul inzwischen entfernt).
    confirm = null;
    branchOpen = stashOpen = tagOpen = jumpOpen = extOpen = false;
    untrack(() => refresh(s, false)); // refresh liest status, sonst laedt jeder neue Status erneut: Endlosschleife
  });

  // Nur frisch gelesene Staende melden: der gemerkte kann einen alten Branch zeigen.
  const remembered = untrack(() => s.status);
  $effect(() => {
    const st = s.status;
    if (st && st !== remembered && !s.trail.length) untrack(() => onbranch?.(st.branch ?? st.head.slice(0, 7)));
  });

  // Entscheidungen im Merge-Editor und das Sprungziel gehoeren zu dieser Instanz.
  let gone = false;
  onDestroy(() => {
    gone = true;
    s.conflictPath = s.jumpTo = null;
    s.mergeDirty = false;
  });

  // Konto des Repos (git config ocui.account) fuer Push/Pull/API und die Commit-Identitaet.
  let acct = $state<RepoAccount | null>(null);
  const acctFor = $derived(accounts.find((a) => accountId(a) === acct?.effective) ?? null);
  const hostAccounts = $derived(accounts.filter((a) => a.host === acct?.host));

  // Konten ohne Token im Schluesselbund: im Kontomenue markiert (Pull Requests, Releases, CI gehen damit nicht).
  let noToken = $state<Set<string>>(new Set());
  async function checkTokens() {
    const missing = await Promise.all(hostAccounts.map((a) => forge.hasToken(a.kind, a.host, a.user).then((ok) => (ok ? "" : accountId(a)), () => "")));
    noToken = new Set(missing.filter(Boolean));
  }

  async function loadAccount() {
    const r = cur;
    try {
      const res = await forge.repoAccount(r);
      if (r === cur) acct = res;
    } catch (e) {
      if (r === cur) s.error = t("Konto: {error}", { error: String(e) });
    }
  }

  $effect(() => {
    cur;
    acct = null;
    loadAccount();
  });

  // Nach An-/Abmelden: Konto neu bestimmen, Forge-Panels laden mit dem neuen Token nach.
  let lastAccounts = untrack(() => accounts);
  $effect(() => {
    if (accounts === lastAccounts) return;
    lastAccounts = accounts;
    untrack(() => {
      loadAccount();
      s.forgeKey++;
    });
  });

  /** Neues Konto setzen; Forge-Panels laden danach mit dessen Token nach. */
  async function setAccount(id: string | null) {
    s.error = "";
    try {
      acct = await forge.setRepoAccount(cur, id);
    } catch (e) {
      s.error = String(e);
    }
    await refresh(s, true, true);
  }

  const reveal = () =>
    invoke("reveal", { path: repo.includes("\\") ? cur.replaceAll("/", "\\") : cur }).catch((e) => (s.error = String(e)));
  // Only one filled action: pull first when behind (push would be rejected anyway), else push when ahead.
  // None during merge/rebase: git refuses both, the banner's Fortsetzen is the action then.
  const hot = $derived(status?.state !== "clean" ? null : status?.behind ? "pull" : status?.ahead ? "push" : null);

  const runCmd = (c: GitCmd, vars: Record<string, string> = {}) =>
    run(s, c.name, () => git.custom(cur, c.command, { REPO: cur, SHA: status?.head ?? "", BRANCH: status?.branch ?? "", ...vars }));

  const doFetch = () => run(s, "Fetch", () => git.fetch(cur));
  const pull = (rebase = false) => run(s, "Pull", () => git.pull(cur, rebase));
  const push = () => run(s, "Push", () => git.push(cur, false));
  const forcePush = () =>
    (confirm = {
      title: "Force-Push",
      message: t("{branch} → {upstream} überschreiben? Commits auf dem Server, die lokal fehlen, werden abgelehnt statt gelöscht. Andere müssen danach neu aufsetzen.", {
        branch: status?.branch ?? "HEAD",
        upstream: status?.upstream ?? "origin",
      }),
      label: "Force-Push",
      run: () => git.push(cur, true),
    });

  async function doConfirm() {
    const c = confirm;
    confirm = null;
    if (c) await run(s, c.title, c.run);
  }

  async function createBranch() {
    if (!branchOpen) return; // doppeltes Enter
    const name = branchName.trim();
    branchOpen = false;
    if (name) await run(s, "Branch", () => git.checkout(cur, name, true, null));
  }

  async function doStash() {
    if (!stashOpen) return; // doppeltes Enter
    const { message, untracked } = stash;
    stashOpen = false;
    await run(s, "Stash", () => git.stashPush(cur, message.trim() || null, untracked));
  }

  const openJump = () => ((jumpRev = ""), (jumpOpen = true));
  function doJump() {
    if (!jumpOpen) return; // doppeltes Enter
    const rev = jumpRev.trim();
    jumpOpen = false;
    // ^{commit}: a tag name jumps to its commit
    if (rev) selectRef(`${rev}^{commit}`);
  }

  // Header overflow ⋯: [label, action, shortcut label?]; further entries just go into this list.
  const more: [string, () => void, string?][] = $derived([
    [t("Zu Commit springen …"), openJump, `${MOD}+G`],
    [t("Tag erstellen …"), () => (tagOpen = true)],
    ...(active().some((m) => m.contributes.settings.some((d) => d.scope === "repo"))
      ? [[t("Erweiterungen für dieses Projekt …"), () => (extOpen = true)] as [string, () => void]]
      : []),
  ]);
  let extOpen = $state(false);

  function doTag(name: string, message: string | null, push: boolean) {
    tagOpen = false;
    const dir = cur; // nach dem await ist die Ansicht evtl. abgebaut
    run(s, push ? "Tag-Push" : "Tag", async () => {
      await git.tagCreate(dir, name, "HEAD", message);
      if (push) return git.tagPush(dir, name);
    });
  }

  /** Gleiche Ref zweimal anklicken soll erneut springen, daher kurz auf null. */
  async function selectRef(ref: string) {
    if (!(await canLeave(repo))) return;
    s.conflictPath = null;
    s.tab = "history";
    s.jumpTo = null;
    await tick();
    s.jumpTo = ref;
  }

  function onkeydown(e: KeyboardEvent) {
    const ctrl = (e.ctrlKey || e.metaKey) && !e.altKey; // AltGr = Strg+Alt
    const k = e.key.toLowerCase();
    // Strg+1/2/3 switch views globally, so tabs use Alt+digit (e.code: macOS Option changes e.key).
    const alt = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
    if (alt && e.code === "Digit1") s.tab = "changes";
    else if (alt && e.code === "Digit2") s.tab = "history";
    else if (alt && e.code === "Digit3") s.tab = "releases";
    else if (alt && e.code === "Digit4") s.tab = "ci";
    else if (alt && e.code === "Digit5" && isUnity) s.tab = "unity";
    else if (ctrl && e.shiftKey && k === "f") doFetch();
    else if (ctrl && e.shiftKey && k === "p") push();
    else if (ctrl && e.shiftKey && k === "l") pull();
    else if (ctrl && !e.shiftKey && k === "g") openJump();
    else if (e.key === "F5") reload();
    else return;
    e.preventDefault();
  }
</script>

<svelte:window {onkeydown} onfocus={() => refresh(s, false)} />

<!-- iconOnly: unter lg nur das Icon (Tooltip behaelt den Text), damit der Branch-Name im Kopf Platz hat. -->
{#snippet tool(label: string, title: string, onclick: () => void, Icon: typeof CloudDownloadIcon, hot = false, iconOnly = false)}
  <Button
    variant={hot ? "glow" : "ghost"}
    size="sm"
    class="gap-1.5 rounded-full"
    {onclick}
    {title}
    disabled={!!busy}
  >
    <Icon class="size-3.5" />
    <span class={iconOnly ? "max-lg:sr-only" : "max-sm:sr-only"}>{label}</span>
  </Button>
{/snippet}

<!-- Third tuple field: checkmark state; when any item has one, all items reserve the check column. -->
{#snippet menu(items: [string, () => void, boolean?][], title = t("Weitere Optionen"))}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger
      class="text-muted-foreground hover:bg-secondary hover:text-foreground -ml-1 grid h-7 w-4 place-items-center rounded-full disabled:opacity-50"
      disabled={!!busy}
      {title}
      aria-label={title}><ChevronDownIcon class="size-3" /></DropdownMenu.Trigger
    >
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        align="start"
        class={menuContent}
      >
        {#each items as [label, onSelect, checked] (label)}
          <DropdownMenu.Item class={menuItem} {onSelect}>
            {#if items.some((i) => i[2] !== undefined)}<CheckIcon class="size-3 {checked ? '' : 'invisible'}" />{/if}
            {label}
          </DropdownMenu.Item>
        {/each}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
{/snippet}

<div data-ui="git" class="flex h-full min-h-0 flex-col gap-2 p-2 text-ui">
  <div data-ui="git.toolbar" class="bg-card glow ring-foreground/5 rounded-xl shadow-lg ring-1 shadow-black/10 dark:shadow-black/30 flex items-center gap-0.5 px-2 py-1.5">
    {#if status}
      <!-- min-w-8: when narrow (e.g. theme editor open) only the text truncates, the icon never slides under Fetch.
           Below md every pixel goes to the buttons, the account button would leave the window. -->
      <div class="mr-3 flex min-w-8 items-center gap-2.5 max-md:min-w-0 overflow-hidden" title={status.upstream ?? t("Kein Upstream")}>
        <div
          class="from-primary to-[var(--primary-2,color-mix(in_oklab,var(--primary)_50%,transparent))] text-primary-foreground shadow-primary/30 grid size-8 shrink-0 place-items-center rounded-lg bg-linear-to-br shadow-md max-sm:hidden"
        >
          {#if busy}
            <LoaderCircleIcon class="size-4 animate-spin" />
          {:else}
            <GitBranchIcon class="size-4" />
          {/if}
        </div>
        <div class="flex min-w-0 flex-col leading-tight">
          <span class="text-muted-foreground flex min-w-0 items-center gap-1 truncate text-meta">
            {#each [repo.split(/[\\/]/).filter(Boolean).pop(), ...s.trail] as name, i (i)}
              {#if i}<span class="opacity-60">›</span>{/if}
              {#if i < s.trail.length}
                <TextButton tone="plain" underline class="block truncate" title={t("Zurück zu {name}", { name: name ?? "" })} onclick={() => goto(s.trail.slice(0, i))}>{name}</TextButton>
              {:else}
                <span class="truncate">{name}</span>
              {/if}
            {/each}
          </span>
          <span class="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
            <span class="min-w-0 truncate font-mono text-ui font-semibold">{status.branch ?? `detached ${status.head.slice(0, 7)}`}</span>
            {#if status.ahead}<span class="bg-primary/15 text-primary rounded-full px-1.5 font-mono text-[10px]">↑{status.ahead}</span>{/if}
            {#if status.behind}<span class="bg-warning/15 text-warning rounded-full px-1.5 font-mono text-[10px]">↓{status.behind}</span>{/if}
            {#if status.upstream && !status.ahead && !status.behind}
              <span class="text-success flex items-center gap-1 text-meta"><span class="bg-success size-1.5 rounded-full"></span>{t("synchron")}</span>
            {/if}
          </span>
        </div>
      </div>
    {/if}
    {@render tool("Fetch", `Fetch (${MOD}+${SHIFT}+F)`, doFetch, CloudDownloadIcon)}
    {@render tool(status?.behind ? `Pull ${status.behind}` : "Pull", `Pull (${MOD}+${SHIFT}+L)`, () => pull(), DownloadIcon, hot === "pull")}
    {@render menu([
      ["Pull (Merge)", () => pull(false), true],
      ["Pull (Rebase)", () => pull(true), false],
    ], t("Pull-Optionen"))}
    {@render tool(status?.ahead ? `Push ${status.ahead}` : "Push", `Push (${MOD}+${SHIFT}+P)`, push, UploadIcon, hot === "push")}
    {@render menu([["Force-Push (--force-with-lease) …", forcePush]], t("Push-Optionen"))}
    <span class="bg-border mx-1.5 h-4 w-px"></span>
    {@render tool("Stash", t("Änderungen stashen"), () => ((stash = { message: "", untracked: true }), (stashOpen = true)), ArchiveIcon, false, true)}
    {@render tool("Branch", t("Neuer Branch ab HEAD"), () => ((branchName = ""), (branchOpen = true)), GitBranchPlusIcon, false, true)}
    <span class="flex-1"></span>
    <!-- Narrow window: Explorer and account drop their text, the tooltip keeps it. -->
    <Button variant="ghost" size="sm" class="gap-1.5 rounded-full" onclick={reveal} title={t("Ordner im {app} öffnen ({mod}+{shift}+E)", { app: FILES_APP, mod: MOD, shift: SHIFT })}>
      <FolderOpenIcon class="size-3.5" />
      <span class="max-lg:hidden">{FILES_APP}</span>
    </Button>
    <IconButton size="md" class="mx-0.5" label={t("Aktualisieren")} title={t("Aktualisieren (F5)")} onclick={reload}><RefreshIcon class="size-3.5" /></IconButton>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <IconButton {...props} size="md" class="mx-0.5" label={t("Weitere Aktionen")}><EllipsisIcon class="size-3.5" /></IconButton>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" class={menuContent}>
          {#each more as [label, onSelect, keys] (label)}
            <DropdownMenu.Item class={menuItem} {onSelect}>
              {label}
              {#if keys}<kbd class={menuShortcut}>{keys}</kbd>{/if}
            </DropdownMenu.Item>
          {/each}
          <DropdownMenu.Separator class={menuSeparator} />
          {#each gitCmds.filter((c) => !usesFile(c)) as c (c.name)}
            <DropdownMenu.Item class={menuItem} onSelect={() => runCmd(c)}>{c.name}</DropdownMenu.Item>
          {:else}
            <DropdownMenu.Item class={menuItem} disabled>{t("Eigene Befehle unter Einstellungen › Git")}</DropdownMenu.Item>
          {/each}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
    {#if acct}
      <DropdownMenu.Root onOpenChange={(o) => o && (loadAccount(), checkTokens())}>
        <DropdownMenu.Trigger
          class="text-muted-foreground hover:bg-secondary hover:text-foreground flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-meta whitespace-nowrap"
          title={acct.name || acct.email ? t("Commit als: {name} <{email}>", { name: acct.name ?? "?", email: acct.email ?? "?" }) : t("Keine Commit-Identität gesetzt")}
        >
          {#if acctFor?.avatar}
            <img src={acctFor.avatar} alt="" class="size-4 rounded-full" />
          {:else}
            <UserIcon class="size-3.5" />
          {/if}
          <span class="max-w-40 truncate max-lg:hidden">
            {#if acct.effective}
              {acct.effective.slice(acct.effective.lastIndexOf(":") + 1)}
              {#if !acct.account}<span class="opacity-60">{t("(automatisch)")}</span>{/if}
            {:else}
              {t("System-Git")}
            {/if}
          </span>
          <ChevronDownIcon class="size-3" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            class={menuContent}
          >
            {#each hostAccounts as a (accountId(a))}
              <DropdownMenu.Item
                class={menuItem}
                onSelect={() => setAccount(accountId(a))}
              >
                <CheckIcon class="size-3 {acct.account === accountId(a) ? '' : 'invisible'}" />
                {a.user}<span class="text-muted-foreground font-mono text-meta">@{a.host}</span>
                {#if noToken.has(accountId(a))}<span class="text-warning ml-auto pl-3 text-meta">{t("Token fehlt")}</span>{/if}
              </DropdownMenu.Item>
            {/each}
            <DropdownMenu.Item
              class={menuItem}
              onSelect={() => setAccount(null)}
            >
              <CheckIcon class="size-3 {acct.account ? 'invisible' : ''}" />
              {t("Automatisch (System-Git)")}
            </DropdownMenu.Item>
            <DropdownMenu.Separator class={menuSeparator} />
            <DropdownMenu.Item class={menuItem} onSelect={onaccounts}
              >{t("Konten verwalten …")}</DropdownMenu.Item
            >
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    {/if}
    {#if busy}
      <span class="text-muted-foreground mr-2 flex shrink-0 items-center gap-1.5 text-meta whitespace-nowrap" role="status">
        <LoaderCircleIcon class="size-3.5 animate-spin" /><span class="max-sm:sr-only">{t("{action} läuft …", { action: busy })}</span>
      </span>
    {/if}
  </div>

  {#if status && status.state !== "clean"}
    <div class="ring-warning/25 flex items-center gap-2 rounded-xl bg-warning/10 px-3 py-1.5 text-warning ring-1">
      <TriangleAlertIcon class="size-3.5" />
      <span class="flex-1">
        {conflicts === 1
          ? t("{op} läuft – 1 Konflikt offen", { op: STATE_LABEL[status.state] })
          : conflicts
            ? t("{op} läuft – {n} Konflikte offen", { op: STATE_LABEL[status.state], n: conflicts })
            : t("{op} läuft – keine Konflikte mehr", { op: STATE_LABEL[status.state] })}
      </span>
      <Button size="xs" variant={conflicts ? "secondary" : "default"} disabled={!!busy} onclick={() => run(s, t("Fortsetzen"), () => git.continue(cur))}
        >{t("Fortsetzen")}</Button
      >
      <Button
        variant="ghost"
        size="xs"
        disabled={!!busy}
        onclick={() =>
          (confirm = {
            title: t("{op} abbrechen", { op: STATE_LABEL[status!.state as keyof typeof STATE_LABEL] }),
            message: t("Zum Stand vor dem Vorgang zurückkehren? Bereits gelöste Konflikte gehen verloren."),
            label: t("{op} abbrechen", { op: STATE_LABEL[status!.state as keyof typeof STATE_LABEL] }),
            run: () => git.abort(cur),
          })}>{t("Abbrechen")}</Button
      >
    </div>
  {/if}

  <Notice bind:text={s.error} />
  {#if !s.error}
    <!-- Long output stays until closed: 5 s is too short to reach the button. -->
    <Notice bind:text={s.note} kind="note" timeout={s.cmdOut ? 0 : 5000}>
      {#if s.cmdOut}<TextButton class="shrink-0" onclick={() => (outOpen = true)}>{t("Ausgabe anzeigen")}</TextButton>{/if}
    </Notice>
  {/if}

  {#if status}
    <!-- Sidebar und Inhalt in einer gemeinsamen Karte -->
    <div class="bg-card glow ring-foreground/5 rounded-xl shadow-lg ring-1 shadow-black/10 dark:shadow-black/30 flex min-h-0 flex-1 overflow-hidden">
      <div data-ui="git.sidebar" class="border-border/60 shrink-0 border-r" style="width:{side}px; max-width:max(240px, 25%)">
        <Sidebar
          repo={cur}
          {status}
          refreshKey={s.refreshKey}
          forgeKey={s.forgeKey}
          busy={!!busy}
          track={trackPanel}
          onchange={() => refresh(s)}
          onselectref={selectRef}
          onshowdiff={(title, diff) => (shown = { title, diff })}
          onsubmodule={(p) => goto([...s.trail, p])}
          oncommand={runCmd}
        />
      </div>
      <Splitter bind:size={side} min={160} max={480} key="git.side" />
      <div class="flex min-w-0 flex-1 flex-col">
        {#if s.conflictPath}
          <MergeEditor
            repo={cur}
            path={s.conflictPath}
            bind:dirty={s.mergeDirty}
            onclose={() => {
              s.conflictPath = null;
              s.mergeDirty = false;
              refresh(s);
            }}
          />
        {:else}
          <Tabs
            pill
            bind:value={s.tab}
            tabs={[
              { id: "changes", label: t("Änderungen"), title: `${t("Änderungen")} (Alt+1)`, count: status.files.length },
              { id: "history", label: t("Verlauf"), title: `${t("Verlauf")} (Alt+2)` },
              { id: "releases", label: "Releases", title: "Releases (Alt+3)" },
              { id: "ci", label: "CI", title: `${ciKind === "gitlab" ? "GitLab Pipelines" : ciKind === "github" ? "GitHub Actions" : "CI"} (Alt+4)` },
              ...(isUnity ? [{ id: "unity" as const, label: "Unity", title: "Unity (Alt+5)" }] : []),
            ]}
          />
          <div class="min-h-0 flex-1">
            <!-- Einmal geoeffnet bleiben alle gemountet: Auswahl und Scrollstand ueberleben den Tabwechsel. -->
            <div class="h-full {s.tab === 'changes' ? '' : 'hidden'}">
              <ChangesPanel
                repo={cur}
                {status}
                onedit={edit}
                onsubmodule={(p) => goto([...s.trail, p])}
                oncommand={runCmd}
                busy={!!busy}
                track={(label, action) => track(s, label, action)}
                onchange={(remote = false) => refresh(s, remote, remote)} onconflict={(p) => (s.conflictPath = p)} />
            </div>
            <div class="h-full {s.tab === 'history' ? '' : 'hidden'}">
              <HistoryPanel repo={cur} jumpTo={s.jumpTo} refreshKey={s.refreshKey} busy={!!busy} track={trackPanel} onchange={() => refresh(s)} onedit={edit} oncommand={runCmd} />
            </div>
            {#if seen.releases}
              <div class="h-full {s.tab === 'releases' ? '' : 'hidden'}">
                <ReleasesPanel repo={cur} refreshKey={s.forgeKey} />
              </div>
            {/if}
            {#if seen.ci}
              <div class="h-full {s.tab === 'ci' ? '' : 'hidden'}">
                <PipelinesPanel repo={cur} refreshKey={s.forgeKey} visible={s.tab === "ci"} bind:kind={ciKind} />
              </div>
            {/if}
            {#if seen.unity}
              <div class="h-full {s.tab === 'unity' ? '' : 'hidden'}">
                <UnityPanel {repo} />
              </div>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  {:else if s.loadError}
    <div class="text-muted-foreground flex items-center gap-2 px-4 py-6">
      {t("Status konnte nicht gelesen werden.")}
      <RefreshButton loading={false} onclick={reload} />
    </div>
  {:else if !s.error}
    <p class="text-muted-foreground px-4 py-6">{t("Lese Status …")}</p>
  {/if}
</div>

<AskDialog />

<Dialog.Root bind:open={outOpen}>
  <Dialog.Content class="sm:max-w-2xl">
    <Dialog.Header>
      <Dialog.Title>{s.cmdOut?.title}</Dialog.Title>
    </Dialog.Header>
    <pre class="max-h-96 overflow-auto font-mono text-meta whitespace-pre-wrap">{s.cmdOut?.text}</pre>
    <div class="flex justify-end">
      <Button variant="ghost" size="sm" onclick={() => (outOpen = false)}>{t("Schließen")}</Button>
    </div>
  </Dialog.Content>
</Dialog.Root>

<DiffDialog diff={shown?.diff ?? null} title={shown?.title ?? ""} onclose={() => (shown = null)} />

<ConfirmDialog
  open={confirm !== null}
  title={confirm?.title ?? ""}
  message={confirm?.message}
  action={confirm?.label ?? ""}
  onconfirm={doConfirm}
  oncancel={() => (confirm = null)}
/>

<PromptDialog
  open={branchOpen}
  title={t("Neuer Branch")}
  description={t("Wird ab HEAD angelegt und ausgecheckt.")}
  bind:value={branchName}
  placeholder="feature/…"
  action={t("Anlegen")}
  mono
  onsubmit={createBranch}
  oncancel={() => (branchOpen = false)}
/>

<PromptDialog
  open={jumpOpen}
  title={t("Zu Commit springen")}
  description={t("SHA (auch gekürzt), Tag oder Branch.")}
  bind:value={jumpRev}
  placeholder="a1b2c3d"
  action={t("Springen")}
  mono
  onsubmit={doJump}
  oncancel={() => (jumpOpen = false)}
/>

<TagDialog target={tagOpen ? "HEAD" : null} onsubmit={doTag} oncancel={() => (tagOpen = false)} />

<RepoExtensionsDialog bind:open={extOpen} repo={cur} name={[repo.split(/[\\/]/).filter(Boolean).pop(), ...s.trail].join(" › ")} />

<PromptDialog
  open={stashOpen}
  title={t("Änderungen stashen")}
  bind:value={stash.message}
  placeholder={t("Nachricht (optional)")}
  action={t("Stashen")}
  onsubmit={doStash}
  oncancel={() => (stashOpen = false)}
>
  <Checkbox size="md" bind:checked={stash.untracked}>{t("Neue (untracked) Dateien einschließen")}</Checkbox>
</PromptDialog>
