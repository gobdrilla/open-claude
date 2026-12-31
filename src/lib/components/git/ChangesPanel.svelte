<script lang="ts">
  import { keyCmd, keyText } from "$lib/keys.svelte";
  import { t } from "$lib/i18n";
  import Notice from "$lib/components/Notice.svelte";
  import { Button, Checkbox, ConfirmDialog, ContextItem, Empty, Row, Textarea, fileIcon, menuContent, menuSeparator } from "$lib/atelier-ui";
  import { gitCmds, usesFile, type GitCmd } from "$lib/gitcmds.svelte";
  import { dirname } from "$lib/tree";
  import { FILES_APP, SHIFT, atRef } from "$lib/editor.logic";
  import { sendToClaude } from "$lib/ide.svelte";
  import { reviewCount, sendReview } from "$lib/review.svelte";
  import { ContextMenu } from "bits-ui";
  import { invoke } from "@tauri-apps/api/core";
  import { git, type FileChange, type Status } from "$lib/git";
  import { draftOf } from "$lib/gitstore.svelte";
  import { untrack } from "svelte";
  import { cleanSuggestion, prefixes, ticketFromBranch, withPrefix, withTicket } from "$lib/commitmsg.logic";
  import { prefs } from "$lib/editor.svelte";
  import { hunkPatch, linesPatch, type DiffFile, type Hunk } from "$lib/diff";
  import { pruneSel, rangeSel, toggleSel } from "$lib/selection";
  import DiffView, { type HunkAction } from "./DiffView.svelte";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import FileDiffIcon from "@lucide/svelte/icons/file-diff";
  import CheckIcon from "@lucide/svelte/icons/check";
  import TrashIcon from "@lucide/svelte/icons/trash-2";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import MinusIcon from "@lucide/svelte/icons/minus";

  let {
    repo,
    status,
    onchange,
    onconflict,
    onedit,
    onsubmodule,
    oncommand,
    busy: viewBusy,
    track,
  }: {
    repo: string;
    /** Laeuft gerade eine Git-Aktion der Ansicht; Anzeige und Sperre macht GitView ueber track. */
    busy: boolean;
    track: <T>(label: string, action: () => Promise<T>) => Promise<T>;
    /** Run a custom command (Settings › Git) with these vars. */
    oncommand?: (c: GitCmd, vars: Record<string, string>) => void;
    status: Status;
    /** remote: Remote-Stand hat sich geaendert (Push), Seitenleiste und Verlauf neu laden. */
    onchange: (remote?: boolean) => void;
    onconflict: (path: string) => void;
    onedit?: (path: string, line?: number) => void;
    onsubmodule: (path: string) => void;
  } = $props();

  // Entwurf, Sperre und Fehler liegen im Store: ein Commit laeuft weiter, wenn die Ansicht abgebaut wird.
  // GitView baut das Panel beim Ebenenwechsel neu, `repo` steht also je Instanz fest.
  const dir = untrack(() => repo);
  const changed = untrack(() => onchange);
  const d = draftOf(dir);

  const fileCmds = $derived(gitCmds.filter(usesFile));
  const conflicts = $derived(status.files.filter((f) => f.conflict));
  const staged = $derived(status.files.filter((f) => !f.conflict && f.index !== "." && f.index !== "?"));
  const unstaged = $derived(status.files.filter((f) => !f.conflict && f.worktree !== "."));

  let sel = $state<{ path: string; staged: boolean } | null>(null);
  // null = Diff der gewaehlten Datei laedt noch
  let diff = $state<string | null>("");

  // Nach Statuswechsel: Datei auf der anderen Seite weiter zeigen, falls sie nur dort noch liegt.
  $effect(() => {
    if (!sel) return;
    const { path, staged: s } = sel;
    const here = (s ? staged : unstaged).some((f) => f.path === path);
    const there = (s ? unstaged : staged).some((f) => f.path === path);
    if (!here) sel = there ? { path, staged: !s } : null;
  });

  // Mehrfachauswahl: immer nur in einer der beiden Listen. Konflikte stehen in keiner davon.
  let pick = $state<{ staged: boolean; paths: string[] }>({ staged: false, paths: [] });
  let anchor = ""; // Startpunkt fuer Umschalt+Klick
  const paths = (fs: FileChange[]) => fs.map((f) => f.path);

  // Was aus dem Status verschwindet, faellt aus der Auswahl (sonst waere es beim Wiederauftauchen wieder gewaehlt).
  $effect(() => {
    const kept = pruneSel(pick.paths, paths(pick.staged ? staged : unstaged));
    if (kept.length !== pick.paths.length) pick.paths = kept;
  });

  // Wirksame Auswahl; ohne eigene Auswahl zaehlt die Datei, deren Diff gerade gezeigt wird.
  const chosen = $derived.by(() => {
    const kept = pruneSel(pick.paths, paths(pick.staged ? staged : unstaged));
    if (kept.length || !sel) return { staged: pick.staged, paths: kept };
    return { staged: sel.staged, paths: [sel.path] };
  });
  const chosenSet = $derived(new Set(chosen.paths));
  const isChosen = (f: FileChange, isStaged: boolean) => chosen.staged === isStaged && chosenSet.has(f.path);
  const chosenIn = (files: FileChange[], isStaged: boolean) =>
    chosen.staged === isStaged ? files.filter((f) => chosenSet.has(f.path)) : [];

  function pickRow(e: MouseEvent, f: FileChange, files: FileChange[], isStaged: boolean) {
    // WebKit fokussiert Buttons beim Klick nicht; ohne Fokus kaemen Leertaste/Strg+A/Esc nicht an.
    (e.currentTarget as HTMLElement).focus();
    const same = chosen.staged === isStaged;
    let next = [f.path];
    if (e.shiftKey && same) next = rangeSel(paths(files), anchor, f.path);
    else if ((e.ctrlKey || e.metaKey) && same) next = toggleSel(chosen.paths, f.path);
    if (!e.shiftKey || !same) anchor = f.path;
    pick = { staged: isStaged, paths: next };
    if (next.includes(f.path)) sel = { path: f.path, staged: isStaged };
    else if (sel?.path === f.path && sel.staged === isStaged)
      sel = next.length ? { path: next[next.length - 1], staged: isStaged } : null;
  }

  // Alter Diff darf nicht mit den Aktionen der neuen Seite (staged/unstaged) angewendet werden.
  let shownKey = "";
  $effect(() => {
    status; // bei jedem neuen Status neu laden
    const cur = sel;
    const key = cur ? `${cur.staged}:${cur.path}` : "";
    if (key !== shownKey) diff = null;
    shownKey = key;
    if (!cur) return;
    git
      .diff(repo, cur.path, cur.staged)
      .then((d) => sel === cur && (diff = d))
      .catch((e) => {
        d.error = String(e);
        if (sel === cur) diff = "";
      });
  });

  // busy sperrt den Commit, solange eine Aktion laeuft (sonst zwei Commits per doppeltem Strg+Enter).
  const busy = $derived(d.busy > 0);
  async function run(action: () => Promise<unknown>) {
    d.error = "";
    d.busy++;
    try {
      await action();
      changed();
    } catch (e) {
      d.error = String(e);
    } finally {
      d.busy--;
    }
  }

  const move = (fs: FileChange[], isStaged: boolean) =>
    run(() => (isStaged ? git.unstage(repo, paths(fs)) : git.stage(repo, paths(fs))));

  // Nach Stagen per Leertaste: die Datei, die jetzt an derselben Stelle der Liste steht, wie per Klick waehlen
  // (Fokus und Diff bleiben beisammen, sonst stuende der Fokus auf einer Zeile und der Diff waere leer).
  let refocus: { staged: boolean; index: number } | null = null;
  $effect(() => {
    status;
    if (!refocus) return;
    const { staged: s, index } = refocus;
    refocus = null;
    const here = document.querySelectorAll<HTMLElement>(`[data-file-list="${s}"]`);
    const el = here[Math.min(index, here.length - 1)] ?? document.querySelector<HTMLElement>("[data-file-list]");
    // bubbles: Svelte 5 delegates onclick to the root.
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

  // Bestaetigung fuer Verwerfen.
  let confirm = $state<{
    title: string;
    message: string;
    files?: FileChange[];
    run: () => Promise<unknown>;
  } | null>(null);
  function doConfirm() {
    const action = confirm!.run;
    confirm = null;
    run(action);
  }

  const patch = (file: DiffFile, hunk: Hunk, lines: Set<number>, reverse: boolean) =>
    lines.size ? linesPatch(file, hunk, lines, reverse) : hunkPatch(file, hunk);

  function apply(p: string, cached: boolean, reverse: boolean) {
    if (!p) d.error = t("Keine geänderte Zeile gewählt.");
    else run(() => git.apply(repo, p, cached, reverse));
  }

  const actions = $derived<HunkAction[]>(
    sel?.staged
      ? [
          {
            label: t("Hunk unstagen"),
            lineLabel: t("Zeilen unstagen"),
            run: (f, h, l) => apply(patch(f, h, l, true), true, true),
          },
        ]
      : [
          {
            label: t("Hunk stagen"),
            lineLabel: t("Zeilen stagen"),
            run: (f, h, l) => apply(patch(f, h, l, false), true, false),
          },
          {
            label: t("Hunk verwerfen"),
            lineLabel: t("Zeilen verwerfen"),
            destructive: true,
            run: (f, h, l) => {
              const p = patch(f, h, l, true);
              confirm = {
                title: l.size ? t("Zeilen verwerfen?") : t("Hunk verwerfen?"),
                message: t("Die Änderungen in {path} gehen verloren.", { path: f.newPath }),
                run: () => git.apply(repo, p, false, true),
              };
            },
          },
        ],
  );

  function discard(fs: FileChange[]) {
    if (fs.length === 0) return;
    const [f] = fs;
    const loose = fs.filter((x) => x.worktree === "?").length;
    const go = () => git.discard(repo, paths(fs));
    confirm =
      fs.length === 1
        ? {
            title: t("Änderungen verwerfen?"),
            message:
              f.worktree === "?"
                ? t("{path} ist nicht versioniert und wird gelöscht.", { path: f.path })
                : t("Alle nicht gestageten Änderungen in {path} gehen verloren.", { path: f.path }),
            run: go,
          }
        : {
            title: t("Änderungen in {n} Dateien verwerfen?", { n: fs.length }),
            message:
              t("Alle nicht gestageten Änderungen in diesen {n} Dateien gehen verloren.", { n: fs.length }) +
              (loose
                ? " " +
                  (loose === fs.length
                    ? t("Alle davon sind nicht versioniert (?) und werden gelöscht.")
                    : loose === 1
                      ? t("1 davon ist nicht versioniert (?) und wird gelöscht.")
                      : t("{n} davon sind nicht versioniert (?) und werden gelöscht.", { n: loose }))
                : "") +
              " " +
              t("Das lässt sich nicht rückgängig machen."),
            files: fs,
            run: go,
          };
  }

  // Staged: back to HEAD. A staged new file becomes untracked and is deleted; renames restore the old path too.
  function discardStaged(f: FileChange) {
    confirm = {
      title: t("Unstagen und verwerfen?"),
      message:
        f.index === "A" || f.index === "C"
          ? t("{path} ist neu und wird gelöscht.", { path: f.path })
          : t("Alle Änderungen in {path} (gestaget und nicht gestaget) gehen verloren.", { path: f.path }),
      // a copy's source keeps its own changes
      run: () => git.discardStaged(repo, f.path, f.index === "C" ? null : f.orig),
    };
  }

  function reveal(f: FileChange) {
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    const p = dir ? `${repo}/${dir}` : repo;
    // Nur Windows-Pfade umschreiben, sonst waere der Pfad auf macOS/Linux kaputt.
    run(() => invoke("reveal", { path: repo.includes("\\") ? p.replaceAll("/", "\\") : p }));
  }

  // ---------- Commit ----------
  const subjectLen = $derived(d.message.split("\n")[0].length);
  let msgRef = $state<HTMLTextAreaElement | null>(null);
  const msgHint = $derived.by(() => {
    const commit = keyText("git.commit");
    const push = keyText("git.commitPush");
    // Der uebliche Fall (nur Umschalt mehr) bleibt kurz.
    const also = !push ? "" : push === commit.replace(/[^+]+$/, `${SHIFT}+$&`) ? t("mit {shift} auch pushen", { shift: SHIFT }) : t("{key} pusht auch", { key: push });
    const hint = [commit, also].filter(Boolean).join(" · ");
    return hint ? `${t("Commit-Nachricht")} (${hint})` : t("Commit-Nachricht");
  });

  // Hints: commit types the project already uses, ticket key from the branch name.
  let subjects = $state<string[]>([]);
  $effect(() => {
    const r = repo;
    status.head; // reload after each commit or refresh
    git
      .log(r, null, 0, 200)
      .then((cs) => r === repo && (subjects = cs.map((c) => c.subject)))
      .catch(() => {});
  });
  const types = $derived(prefixes(subjects));
  const ticket = $derived(ticketFromBranch(status.branch));
  // Disabled rather than hidden once typing starts: the hint row must not jump away.
  const canSuggest = $derived(prefs.ai && staged.length > 0);
  function hint(next: string) {
    d.message = next;
    msgRef?.focus();
  }

  async function suggest() {
    d.error = "";
    d.suggesting = true;
    // Shaped like git's own COMMIT_EDITMSG (cursor on top, diff below the scissors), recent subjects for the style.
    const recent = subjects.slice(0, 10).map((s) => `# ${s}\n`).join("");
    try {
      const patch = await git.diff(dir, null, true);
      const raw = await invoke<string>("ai_complete", {
        path: "COMMIT_EDITMSG",
        before: "",
        after: `\n# Please enter the commit message for your changes.\n# Recent commits:\n${recent}# ------------------------ >8 ------------------------\n${patch.slice(0, 12000)}`,
      });
      const s = cleanSuggestion(raw);
      if (!s) d.error = t("Kein Vorschlag, gleich noch mal versuchen.");
      else if (!d.message.trim()) d.message = s;
    } catch (e) {
      d.error = String(e);
    } finally {
      d.suggesting = false;
    }
  }
  const canCommit = $derived(!busy && d.message.trim() !== "" && (d.amend || staged.length > 0));

  async function toggleAmend() {
    if (!d.amend) {
      if (d.message === d.amendMsg) d.message = "";
      d.amendMsg = d.amendHead = "";
      return;
    }
    d.error = "";
    d.amendHead = status.head;
    if (d.message.trim()) return;
    try {
      const head = await git.show(dir, "HEAD");
      if (!d.amend || d.message.trim()) return;
      d.message = d.amendMsg = head.body.trim() ? `${head.commit.subject}\n\n${head.body.trim()}` : head.commit.subject;
    } catch (e) {
      d.error = String(e);
    }
  }
  // Amend gilt dem Commit, bei dem es angehakt wurde: kommt ein neuer dazu (Claude, Terminal), abwaehlen statt
  // den falschen umzuschreiben. Eine selbst getippte Nachricht bleibt.
  $effect(() => {
    if (!d.amend || d.busy || !d.amendHead || status.head === d.amendHead) return;
    untrack(() => {
      d.amend = false;
      toggleAmend();
      d.error = t("Amend abgewählt: Inzwischen gibt es einen anderen letzten Commit.");
    });
  });

  function commit(push = false) {
    if (!canCommit) return;
    const action = async () => {
      const sent = d.message;
      await git.commit(dir, sent, d.amend);
      // Waehrend des Commits (Hooks) Getipptes bleibt stehen.
      if (d.message === sent) d.message = "";
      d.amendMsg = d.amendHead = "";
      d.amend = false;
      if (!push) return;
      // Der Commit steht schon: Liste sofort aktualisieren, ein Push-Fehler darf ihn nicht verstecken.
      changed();
      await git.push(dir, false).catch((e) => {
        throw t("Commit erstellt, Push fehlgeschlagen: {error}", { error: String(e) });
      });
      changed(true);
    };
    // Laeuft schon etwas (z. B. ein Push), dessen Anzeige und Sperre stehen lassen.
    run(() => (viewBusy ? action() : track(push ? "Commit + Push" : "Commit", action)));
  }

  const color: Record<string, string> = {
    M: "text-warning",
    A: "text-success",
    D: "text-destructive",
    R: "text-info",
    C: "text-info",
    "?": "text-muted-foreground",
  };
  const bg: Record<string, string> = {
    M: "bg-warning/15",
    A: "bg-success/15",
    D: "bg-destructive/15",
    R: "bg-info/15",
    C: "bg-info/15",
  };
</script>

{#snippet list(title: string, files: FileChange[], isStaged: boolean)}
  {@const picked = chosenIn(files, isStaged)}
  <!-- min-h: Kopf plus gut zwei Dateien; bei wenig Hoehe scrollt die Spalte, statt die Listen zu zerquetschen. -->
  <div class="bg-background/50 ring-foreground/5 @container flex min-h-20 flex-1 flex-col overflow-hidden rounded-xl ring-1">
    <div class="flex items-center gap-2 px-2 py-1.5 whitespace-nowrap {isStaged ? 'bg-success/8' : 'bg-warning/8'}">
      <span class="size-2 shrink-0 rounded-full {isStaged ? 'bg-success shadow-success/50' : 'bg-warning shadow-warning/50'} shadow-[0_0_6px]"></span>
      <span class="min-w-0 flex-1 truncate text-meta font-semibold">{title}</span>
      <span
        class="rounded-full px-1.5 font-mono text-[10px] {isStaged ? 'bg-success/15 text-success' : 'bg-warning/15 text-warning'}"
        >{files.length}</span
      >
      <Button
        variant="ghost"
        size="2xs"
        class="shrink-0"
        title={isStaged ? t("Alles unstagen") : t("Alles stagen")}
        disabled={files.length === 0}
        onclick={() => move(files, isStaged)}
      >
        <!-- Narrow column: "stagen"/"unstagen", then only + / −, so the list title stays readable. -->
        <!-- At 900 px window width the column is ~15rem: with "stagen" the title was cut to "Nicht ge…". -->
        <span class="@max-[17rem]:hidden">{isStaged ? t("Alles unstagen") : t("Alles stagen")}</span><span class="hidden @max-[17rem]:inline @max-[16rem]:hidden">{isStaged ? t("unstagen") : t("stagen")}</span>
        {#if isStaged}<MinusIcon class="hidden @max-[16rem]:block" />{:else}<PlusIcon class="hidden @max-[16rem]:block" />{/if}
      </Button>
      {#if !isStaged}
        <!-- Icon only: a text button pushed the list title down to "Nicht …" at 1280 px. -->
        <Button
          variant="ghost-danger"
          size="2xs"
          class="shrink-0"
          title={t("Alle verwerfen …")}
          aria-label={t("Alle verwerfen …")}
          disabled={files.length === 0 || busy}
          onclick={() => discard(files)}
        >
          <TrashIcon />
        </Button>
      {/if}
    </div>
    {#if picked.length > 1}
      <div class="bg-primary/10 mx-1 mt-1 flex flex-wrap items-center gap-1 rounded-md px-2 py-0.5">
        <span class="text-muted-foreground flex-1 text-meta whitespace-nowrap">{t("{n} ausgewählt", { n: picked.length })}</span>
        <Button
          variant="ghost"
          size="2xs"
          disabled={busy}
          title={isStaged ? t("Ausgewählte unstagen") : t("Ausgewählte stagen")}
          onclick={() => move(picked, isStaged)}
        >
          {isStaged ? t("Unstagen") : t("Stagen")}
        </Button>
        {#if !isStaged}
          <Button
            variant="ghost-danger"
            size="2xs"
            disabled={busy}
            title={t("Ausgewählte verwerfen …")}
            onclick={() => discard(picked)}
          >
            {t("Verwerfen …")}
          </Button>
        {/if}
      </div>
    {/if}
    <div class="min-h-0 flex-1 overflow-y-auto p-1">
      {#each files as f (f.path)}
        {@const code = isStaged ? f.index : f.worktree}
        {@const fi = fileIcon(f.path)}
        {@const dir = dirname(f.path)}
        <!-- Wie im Dateimanager: Menue wirkt auf die ganze Auswahl, wenn die Zeile dazugehoert, sonst nur auf sie. -->
        {@const multi = isChosen(f, isStaged) && picked.length > 1}
        <ContextMenu.Root>
          <ContextMenu.Trigger>
            <Row
              class="select-none"
              selected={isChosen(f, isStaged) || (sel?.path === f.path && sel.staged === isStaged)}
              title={f.orig ? `${f.orig} → ${f.path}` : f.path}
              data-file-list={isStaged}
              onclick={(e) => pickRow(e, f, files, isStaged)}
              ondblclick={() => move([f], isStaged)}
              onkeydown={(e) => {
                if (e.key === " ") {
                  e.preventDefault();
                  refocus = { staged: isStaged, index: files.indexOf(f) };
                  move([f], isStaged);
                } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
                  e.preventDefault();
                  pick = { staged: isStaged, paths: paths(files) };
                  if (sel?.staged !== isStaged) sel = { path: f.path, staged: isStaged };
                } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.altKey && !e.ctrlKey && !e.metaKey) {
                  // Ueber beide Listen hinweg wie ein Klick; Umschalt erweitert die Auswahl (nur innerhalb einer Liste).
                  e.preventDefault();
                  const all = [...document.querySelectorAll<HTMLElement>("[data-file-list]")];
                  const next = all[all.indexOf(e.currentTarget) + (e.key === "ArrowDown" ? 1 : -1)];
                  // bubbles: Svelte 5 delegates onclick to the root, a non-bubbling click never reaches pickRow.
                  next?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: e.shiftKey }));
                  next?.scrollIntoView({ block: "nearest" });
                } else if (e.key === "Escape" && picked.length > 1) {
                  // Nur die Mehrfachauswahl aufheben (Diff bleibt stehen) und die Ansicht nicht verlassen;
                  // ohne Mehrfachauswahl geht Esc wie bisher ans Fenster (+page.svelte: zurueck).
                  e.stopPropagation();
                  pick = { staged: isStaged, paths: [] };
                }
              }}
            >
              <fi.icon class="size-3.5 shrink-0 {fi.tint}" />
              <span class="min-w-0 flex-1 truncate"
                ><span class="font-medium">{f.path.slice(dir ? dir.length + 1 : 0)}</span
                >{#if dir}<span class="text-muted-foreground ml-1.5 text-meta">{dir}</span>{/if}</span
              >
              <span
                class="grid size-4 shrink-0 place-items-center rounded font-mono text-meta font-bold {color[code] ?? ''} {bg[code] ?? 'bg-secondary'}"
                >{code}</span
              >
            </Row>
          </ContextMenu.Trigger>
          <ContextMenu.Portal>
            <ContextMenu.Content class={menuContent}>
              {#if multi}
                <ContextItem
                  label={isStaged ? t("Ausgewählte unstagen ({n})", { n: picked.length }) : t("Ausgewählte stagen ({n})", { n: picked.length })}
                  onSelect={() => move(picked, isStaged)}
                />
                {#if !isStaged}
                  <ContextItem
                    label={t("Ausgewählte verwerfen ({n}) …", { n: picked.length })}
                    onSelect={() => discard(picked)}
                    destructive
                  />
                {/if}
              {:else}
                <ContextItem label={isStaged ? t("Unstagen") : t("Stagen")} onSelect={() => move([f], isStaged)} />
                {#if !isStaged}
                  <ContextItem label={t("Änderungen verwerfen …")} onSelect={() => discard([f])} destructive />
                {:else}
                  <ContextItem label={t("Unstagen und verwerfen …")} onSelect={() => discardStaged(f)} destructive />
                {/if}
              {/if}
              {#if onedit && code !== "D"}
                <ContextItem label={t("Im Editor öffnen")} onSelect={() => onedit(f.path)} />
              {/if}
              <ContextItem
                label={multi ? t("Ausgewählte an Claude ({n})", { n: picked.length }) : t("An Claude")}
                onSelect={() => sendToClaude(repo, (multi ? picked : [f]).map((x) => atRef(x.path)).join(""))}
              />
              <ContextItem label={t("Im {app} zeigen", { app: FILES_APP })} onSelect={() => reveal(f)} />
              <ContextItem label={t("Pfad kopieren")} onSelect={() => navigator.clipboard.writeText(f.path)} />
              {#if oncommand && !multi && fileCmds.length}
                <ContextMenu.Separator class={menuSeparator} />
                {#each fileCmds as g (g.name)}
                  <ContextItem label={g.name} onSelect={() => oncommand(g, { FILE: f.path })} />
                {/each}
              {/if}
            </ContextMenu.Content>
          </ContextMenu.Portal>
        </ContextMenu.Root>
      {:else}
        <p class="text-muted-foreground px-2 py-1 text-meta">{t("Keine.")}</p>
      {/each}
    </div>
  </div>
{/snippet}

<div data-ui="git.changes" class="flex h-full min-h-0 flex-col text-ui">
  <Notice bind:text={d.error} />
  <div class="flex min-h-0 flex-1">
    <!-- Schrumpft mit, damit auch im kleinen Fenster Platz fuer den Diff bleibt -->
    <!-- Unter lg die halbe Breite: bei 900 px wurden sonst Listentitel und Commit-Bereich gequetscht -->
    <div class="border-border/60 flex w-2/5 max-w-80 min-w-48 shrink-0 max-[560px]:min-w-0 flex-col gap-2 overflow-y-auto border-r p-2 max-lg:w-1/2">
      {#if conflicts.length}
        <div class="ring-destructive/30 max-h-40 shrink-0 overflow-y-auto rounded-xl p-1 ring-1">
          <div class="bg-destructive/15 text-destructive flex items-center gap-1.5 rounded-md px-2 py-1 font-semibold">
            <TriangleAlertIcon class="size-3.5" />
            <span class="flex-1">{t("Konflikte")}</span>
            <span class="font-mono text-meta">{conflicts.length}</span>
          </div>
          {#each conflicts as f (f.path)}
            <Row tone="danger" density="compact" title={t("Im Merge-Editor öffnen")} onclick={() => onconflict(f.path)}>
              <span class="w-3 shrink-0 text-center font-mono font-bold">U</span>
              <span class="min-w-0 flex-1 truncate font-mono" title={f.path}>{f.path}</span>
            </Row>
          {/each}
        </div>
      {/if}
      {@render list(t("Gestaged"), staged, true)}
      {@render list(t("Nicht gestaged"), unstaged, false)}

      <!-- Commit -->
      <div class="bg-background/60 ring-foreground/5 flex flex-col gap-1.5 rounded-xl p-2 ring-1">
        <Textarea
          density="xs"
          class="bg-background dark:bg-background field-sizing-fixed h-24 min-h-0 resize-none font-mono [@media(max-height:640px)]:h-14"
          placeholder={msgHint}
          spellcheck={true}
          bind:ref={msgRef}
          bind:value={d.message}
          onkeydown={(e) => {
            const cmd = keyCmd(e, "git");
            if (cmd === "git.commit" || cmd === "git.commitPush") {
              e.preventDefault();
              // Amend braeuchte nach einem Push Force: das bleibt dem Force-Push in der Toolbar.
              commit(cmd === "git.commitPush" && !d.amend);
            }
          }}
        />
        {#if (types.length || ticket || canSuggest) && !d.amend}
          <!-- Schmale Chips: die Typen passen auch in der schmalen Spalte in eine Zeile -->
          <div class="flex flex-wrap gap-0.5">
            {#each types as ty (ty)}
              <Button variant="ghost" size="2xs" class="px-1 font-mono" title={t("Am Anfang einfügen")} onclick={() => hint(withPrefix(d.message, ty + ": "))}>
                {ty}:
              </Button>
            {/each}
            {#if ticket}
              <Button variant="ghost" size="2xs" class="font-mono" title={t("Am Anfang einfügen")} onclick={() => hint(withTicket(d.message, ticket))}>
                {ticket}
              </Button>
            {/if}
            {#if canSuggest}
              <Button
                variant="ghost"
                size="2xs"
                class="ml-auto"
                disabled={d.suggesting || !!d.message.trim()}
                title={d.message.trim() ? t("Nur bei leerer Nachricht") : t("Claude schreibt eine Nachricht zu den gestagten Änderungen")}
                onclick={suggest}
              >
                {d.suggesting ? t("Claude schreibt …") : t("Vorschlag von Claude")}
              </Button>
            {/if}
          </div>
        {/if}
        <div class="flex flex-wrap items-center gap-2">
          <Checkbox size="sm" bind:checked={d.amend} onchange={toggleAmend}>Amend</Checkbox>
          <span
            class="flex-1 font-mono text-meta {subjectLen > 72
              ? 'text-destructive'
              : subjectLen > 50
                ? 'text-warning'
                : 'text-muted-foreground'}"
            title={t("Betreff: bis 50 Zeichen empfohlen, über 72 wird er in vielen Ansichten abgeschnitten")}
          >
            {subjectLen}/50
          </span>
          <!-- Wraps as one unit at narrow widths, and inside itself when even that is too wide; primary last as in dialog footers -->
          <div class="ml-auto flex flex-wrap justify-end gap-2">
            {#if !d.amend}
              <Button size="xs" variant="outline" disabled={!canCommit} onclick={() => commit(true)} title={keyText("git.commitPush") || undefined}>
                Commit + Push
              </Button>
            {/if}
            <Button
              variant="glow"
              size="xs"
              disabled={!canCommit}
              onclick={() => commit()}
            >
              {d.amend ? "Amend" : "Commit"}{staged.length ? ` (${staged.length})` : ""}
            </Button>
          </div>
        </div>
      </div>
    </div>

    <div class="relative min-w-0 flex-1">
      {#if reviewCount(repo)}
        <Button size="xs" class="absolute right-4 bottom-3 z-20 shadow-md" onclick={() => sendReview(repo)}>
          {t("Review an Claude ({n})", { n: reviewCount(repo) })}
        </Button>
      {/if}
      {#if sel && diff === null}
        <p class="text-muted-foreground p-3">{t("Lädt …")}</p>
      {:else if sel && diff?.startsWith("Submodule ")}
        <!-- git diff --submodule=log: Commits seit dem eingetragenen Stand, "<" fallen weg, ">" kommen dazu -->
        <div class="flex flex-col gap-2 p-3">
          <pre class="font-mono text-meta whitespace-pre-wrap">{diff}</pre>
          <Button size="xs" variant="outline" class="self-start" onclick={() => onsubmodule(sel!.path)}>{t("Submodul öffnen")}</Button>
        </div>
      {:else if sel}
        <DiffView diff={diff ?? ""} {actions} {busy} {repo} sides={sel.staged ? ["HEAD", ""] : ["", null]} onopen={onedit} />
      {:else if status.files.length}
        <Empty icon={FileDiffIcon} hint={t("↑↓ wechseln · Leertaste stagen")}>{t("Datei links auswählen, um den Diff zu sehen.")}</Empty>
      {:else}
        <Empty icon={CheckIcon}>{t("Keine Änderungen.")}</Empty>
      {/if}
    </div>
  </div>
</div>

<ConfirmDialog
  open={confirm !== null}
  title={confirm?.title ?? ""}
  message={confirm?.message}
  action={t("Verwerfen")}
  onconfirm={doConfirm}
  oncancel={() => (confirm = null)}
>
  {#if confirm?.files}
    <ul class="border-border max-h-40 overflow-y-auto rounded-md border py-1 font-mono text-meta">
      {#each confirm.files as f (f.path)}
        <li class="flex gap-1.5 px-2" title={f.path}>
          <span class="w-3 shrink-0 text-center font-bold {color[f.worktree] ?? ''}">{f.worktree}</span>
          <span class="min-w-0 flex-1 truncate">{f.path}</span>
        </li>
      {/each}
    </ul>
  {/if}
</ConfirmDialog>
