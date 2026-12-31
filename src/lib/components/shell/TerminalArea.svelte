<script lang="ts">
  // Terminal-Ansicht: ClaudeBar, alle Terminals und dazu (Seite je nach Layout) das Aktivitaets-Panel. Immer gemountet (nur versteckt);
  // die Dialoge hinter den Knoepfen der ClaudeBar gehoeren der Seite.
  import { untrack } from "svelte";
  import ActivityPanel from "$lib/components/ActivityPanel.svelte";
  import ClaudeBar from "$lib/components/ClaudeBar.svelte";
  import Splitter, { stored } from "$lib/components/Splitter.svelte";
  import Terminal from "$lib/components/Terminal.svelte";
  import { open as openFile } from "$lib/editor.svelte";
  import { activitySide } from "$lib/layout.logic";
  import { effective } from "$lib/layouts.svelte";
  import { closeSession, launch, launchGroup, nav, openEdit, openSessionTab } from "$lib/nav.svelte";
  import { pasted } from "$lib/pasteimg.svelte";
  import { isFree, projects } from "$lib/projects.svelte";
  import { restartSession, resumeSession, sessions } from "$lib/sessions.svelte";
  import { shares } from "$lib/share.svelte";

  let { onshare, onskills, onsettings }: { onshare: () => void; onskills: () => void; onsettings: () => void } = $props();

  const activeSession = $derived(sessions.activeSession);
  // Aktivitaets-Panel: Breite (links/rechts), Hoehe (oben/unten) und offen/zu ueberleben den Neustart.
  let sideW = $state(stored("term.side", 360));
  let sideH = $state(stored("term.side.h", 260));
  // Das Layout des Projekts der aktiven Sitzung. Es aendert nur CSS: die Terminals duerfen nie neu mounten.
  const place = $derived(activitySide(effective(activeSession?.repo.path ?? null).claude));
  const vertical = $derived(place === "top" || place === "bottom");
  const flip = $derived(place === "left" || place === "top");
  const PAD = { right: "py-2 pr-2", left: "py-2 pl-2", top: "px-2 pt-2", bottom: "px-2 pb-2" };
  let side = $state(stored("term.side.open", 1) === 1);
  function toggleSide() {
    side = !side;
    try {
      localStorage.setItem("term.side.open", side ? "1" : "0");
    } catch {}
  }
  // Bild aus dem Terminal zeigt das Panel; dafuer muss es offen sein.
  $effect(() => {
    if (pasted.req && !side) untrack(toggleSide);
  });
</script>

<!-- Alle Terminals bleiben gemountet, sonst stirbt claude beim Zurueckgehen. -->
<div data-ui="claude" class="flex min-h-0 flex-1 flex-col {nav.view === 'term' ? '' : 'hidden'}">
  {#if activeSession}
    {@const s = activeSession}
    {@const g = s.group ? projects.repoGroups.find((x) => x.name === s.group) : undefined}
    <ClaudeBar
      id={s.id}
      mode={sessions.modes[s.id]}
      footerEffort={sessions.efforts[s.id]}
      guest={!!s.guest}
      {side}
      ontoggleside={toggleSide}
      share={s.guest ? undefined : { on: !!shares[s.id], guests: shares[s.id]?.guests ?? 0, open: onshare }}
      onnew={s.guest ? undefined : s.group ? g && (() => launchGroup(g, true)) : () => launch(s.repo, true)}
      onskills={s.group || s.guest || isFree(s.repo) ? undefined : onskills}
      {onsettings}
      onrestart={s.guest ? undefined : (m) => restartSession(s.id, m)}
    />
  {/if}
  <!-- ClaudeBar spans the full width so the activity panel starts below its bottom border. -->
  <!-- reading-flow: Tab-Reihenfolge wie sichtbar, auch umgekehrt. -->
  <div
    class="flex min-h-0 flex-1 [reading-flow:flex-visual] {vertical ? (flip ? 'flex-col-reverse' : 'flex-col') : flip ? 'flex-row-reverse' : ''}"
  >
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      <div class="min-h-0 flex-1">
        {#each sessions.list as s (s.id)}
          <Terminal
            id={s.id}
            cwd={s.repo.path}
            dirs={s.dirs}
            resume={s.resume}
            startMode={s.mode}
            guest={s.guest}
            onguest={(cwd) => (s.host = cwd)}
            visible={s.id === sessions.active}
            onexit={() => closeSession(s.id)}
            onmode={(m) => (sessions.modes[s.id] = m)}
            oneffort={(e) => (sessions.efforts[s.id] = e)}
            onfile={async (path, line, col) => {
              await openEdit(s.repo);
              if (nav.editRepo === s.repo) await openFile(s.repo.path, path, line, col && col - 1);
            }}
          />
        {/each}
      </div>
    </div>
    {#if side && activeSession && nav.view === "term"}
      <Splitter
        bind:size={() => (vertical ? sideH : sideW), (v) => (vertical ? (sideH = v) : (sideW = v))}
        axis={vertical ? "y" : "x"}
        invert
        {flip}
        min={vertical ? 160 : 260}
        max={vertical ? Infinity : 720}
        key={vertical ? "term.side.h" : "term.side"}
      />
      <div
        class="min-h-0 shrink-0 {PAD[place]}"
        style={vertical ? `height:${sideH}px; max-height:max(160px, 60%)` : `width:${sideW}px; max-width:max(260px, 40%)`}
      >
        <!-- Verlauf: every tab in this folder counts as open, also those of a repo group starting here. -->
        <ActivityPanel
          cwd={activeSession.host ?? activeSession.repo.path}
          id={activeSession.id}
          guest={!!activeSession.guest}
          history={activeSession.guest
            ? undefined
            : {
                open: sessions.tabGroups
                  .flatMap((g) => g.list)
                  .filter((s) => !s.guest && s.repo.path === activeSession.repo.path)
                  .map((s) => ({ id: s.id, sid: sessions.panels[s.id]?.sid, state: sessions.tabs[s.id] })),
                onopen: openSessionTab,
                onresume: resumeSession,
              }}
        />
      </div>
    {/if}
  </div>
</div>
