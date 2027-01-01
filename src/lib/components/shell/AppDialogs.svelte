<script lang="ts" module>
  // Die Dialoge der Seite (ohne Einstellungen: die haengen an deren Zustand). Offen-Zustand hier im Modul, damit
  // Seite, Tasten und Startlisten-Aufrufe ihn ohne Komponenten-Referenz lesen und setzen.
  import { confirming } from "$lib/confirm.svelte";
  import type { Account } from "$lib/git";
  import { ide } from "$lib/ide.svelte";
  import { pluginUi } from "$lib/plugins/ui.svelte";

  export const dialogs = $state({
    // setup: Erststart; root: Dev-Ordner wechseln
    setup: false,
    root: false,
    settings: false,
    help: false,
    claude: false,
    claudeAccounts: false,
    share: false,
    join: false,
    skills: false,
    profiles: false,
    accounts: false,
    clone: false,
    create: false,
    newSession: false,
  });
  export const gitAccounts = $state({ list: [] as Account[] });

  /** Alle Dialoge ausser der Hilfe (F1 schaltet sie um); die der Startliste zaehlt die Seite selbst dazu. */
  export const dialogOpen = () =>
    dialogs.clone || dialogs.create || dialogs.accounts || dialogs.share || dialogs.join || dialogs.claude || dialogs.setup || dialogs.root ||
    dialogs.profiles || dialogs.skills || dialogs.claudeAccounts || dialogs.settings || !!confirming.q || ide.diffs.length > 0 ||
    !!pluginUi.prompt || !!pluginUi.pick || dialogs.newSession;

  // Nie ein Dialog ueber einem Dialog: ein Unterdialog (Konten, Profile, Hilfe …) ersetzt den aufrufenden und
  // gibt beim Schliessen an ihn zurueck, wie eine Unterseite.
  type Sub = "accounts" | "claudeAccounts" | "claude" | "profiles" | "help";
  let returnTo = $state.raw<{ sub: Sub; reopen: () => void } | null>(null);
  export function openSub(sub: Sub, from: "settings" | "clone" | "create") {
    dialogs[from] = false;
    dialogs[sub] = true;
    returnTo = { sub, reopen: () => (dialogs[from] = true) };
  }
</script>

<script lang="ts">
  import { ConfirmDialog } from "$lib/atelier-ui";
  import PackageIcon from "@lucide/svelte/icons/package";
  import ClaudeAccountsDialog from "$lib/components/ClaudeAccountsDialog.svelte";
  import ClaudeSettingsDialog from "$lib/components/ClaudeSettingsDialog.svelte";
  import PluginDialogs from "$lib/components/editor/PluginDialogs.svelte";
  import AccountsDialog from "$lib/components/git/AccountsDialog.svelte";
  import CloneDialog from "$lib/components/git/CloneDialog.svelte";
  import CreateDialog from "$lib/components/git/CreateDialog.svelte";
  import IdeDiff from "$lib/components/IdeDiff.svelte";
  import JoinDialog from "$lib/components/JoinDialog.svelte";
  import RootDialog from "$lib/components/RootDialog.svelte";
  import SessionPicker from "$lib/components/SessionPicker.svelte";
  import ShareDialog from "$lib/components/ShareDialog.svelte";
  import HelpDialog from "$lib/components/shell/HelpDialog.svelte";
  import ProfilesDialog from "$lib/components/skills/ProfilesDialog.svelte";
  import SkillsDialog from "$lib/components/skills/SkillsDialog.svelte";
  import { answer, answerSave } from "$lib/confirm.svelte";
  import { join } from "$lib/nav.svelte";
  import { isFree, projects, rescan, split } from "$lib/projects.svelte";
  import { saveProfiles, setProjectSkills, skillState } from "$lib/projectskills.svelte";
  import { sessions } from "$lib/sessions.svelte";
  import type { Store } from "$lib/settings";

  // store: null, bis die Seite geladen hat. selected: in der Startliste markiertes Projekt (Skill-Profile).
  let {
    store,
    home,
    mac,
    mod,
    selected,
    oncloned,
  }: { store: Store | null; home: string; mac: boolean; mod: string; selected: string | undefined; oncloned: (path: string) => void } = $props();

  const activeSession = $derived(sessions.activeSession);

  $effect(() => {
    if (!returnTo || dialogs[returnTo.sub]) return;
    const { reopen } = returnTo;
    returnTo = null;
    reopen();
  });

  async function chooseRoot(r: string) {
    projects.root = r;
    await store!.set("root", projects.root);
    dialogs.setup = dialogs.root = false;
    projects.repos = [];
    await rescan();
  }
</script>

<RootDialog open={dialogs.setup || dialogs.root} first={dialogs.setup} root={projects.root} onchoose={chooseRoot} onclose={() => (dialogs.root = false)} />

<HelpDialog bind:open={dialogs.help} {mac} {mod} />
<SessionPicker bind:open={dialogs.newSession} />
<ClaudeSettingsDialog bind:open={dialogs.claude} />
<ClaudeAccountsDialog bind:open={dialogs.claudeAccounts} running={sessions.list.length} />
{#if activeSession && !activeSession.guest}<ShareDialog bind:open={dialogs.share} id={activeSession.id} cwd={activeSession.repo.path} />{/if}
<JoinDialog bind:open={dialogs.join} onjoin={join} />

{#if activeSession && !activeSession.group && !activeSession.guest && !isFree(activeSession.repo)}
  {@const r = activeSession.repo}
  <SkillsDialog
    bind:open={dialogs.skills}
    repo={r.path}
    name={split(r.rel)[1]}
    kind={r.kind}
    store={skillState.store}
    onproject={(ps) => setProjectSkills(r.path, ps)}
  />
{/if}
<ProfilesDialog bind:open={dialogs.profiles} store={skillState.store} repos={projects.repos} repo={selected} onsave={saveProfiles} />

{#if store}
  <AccountsDialog bind:open={dialogs.accounts} {store} bind:accounts={gitAccounts.list} />
{/if}
<CloneDialog
  bind:open={dialogs.clone}
  accounts={gitAccounts.list}
  root={projects.root || home}
  existing={projects.repos.map((r) => r.path)}
  onclone={oncloned}
  onaccounts={() => openSub("accounts", "clone")}
/>
<CreateDialog
  bind:open={dialogs.create}
  accounts={gitAccounts.list}
  root={projects.root || home}
  oncreate={oncloned}
  onaccounts={() => openSub("accounts", "create")}
/>

<IdeDiff />

<!-- ctx.ui.prompt/pick der Erweiterungen, auch wenn gerade nicht der Editor sichtbar ist. -->
<PluginDialogs />

<!-- Ein Dialog fuer alle Rueckfragen aus confirm() (window.confirm geht in der Webview nicht). Nur ausserhalb von
     Dialogen nutzen; in Dialogen fragt die Zeile selbst nach (Inline-Bestaetigung). -->
<ConfirmDialog
  open={!!confirming.q}
  title={confirming.q?.title ?? ""}
  action={confirming.q?.action ?? ""}
  tone={confirming.q?.tone}
  cancel={confirming.q?.cancel}
  save={confirming.q?.save?.label}
  onsave={answerSave}
  wide={!!confirming.q?.items}
  onconfirm={() => answer(true)}
  oncancel={() => answer(false)}
>
  {#if confirming.q?.message}
    <p class="text-muted-foreground text-body break-words whitespace-pre-line">{confirming.q.message}</p>
  {/if}
  {#if confirming.q?.items}
    <ul class="border-border/60 divide-border/60 divide-y rounded-lg border">
      {#each confirming.q.items as it}
        <li class="flex items-start gap-2.5 px-3 py-2">
          <PackageIcon class="text-primary mt-0.5 size-4 shrink-0" />
          <div class="min-w-0">
            <div class="text-body font-medium">{it.name}</div>
            <div class="text-muted-foreground text-ui break-words">{it.detail}</div>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</ConfirmDialog>
