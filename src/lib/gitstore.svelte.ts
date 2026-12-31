// Zustand der Git-Ansicht je Projekt. Lebt auf Modulebene, nicht in GitView: die Ansicht wird beim Wechsel
// abgebaut, Commit-Entwurf, Tab, Submodul-Ebene und laufende Aktionen bleiben. Nur im Speicher, bis das Projekt
// aus der Liste genommen oder geloescht wird. Keine Diffs hier.
import { t } from "./i18n.ts";
import { confirm } from "./confirm.svelte";
import { git, type Status } from "./git.ts";
import { dirKey, droppedWith } from "./gitstore.logic.ts";

export type GitState = {
  repo: string;
  /** Geoeffnete Submodule, je Ebene relativ zur vorigen; alle Git-Aufrufe laufen auf curOf. */
  trail: string[];
  status: Status | null;
  // Notice blendet error aus; ohne eigenes Flag stuende danach ewig "Lese Status …".
  loadError: boolean;
  /** Zuletzt benutztes Panel der Git-Ansicht ("git.changes", ...). */
  tab: string;
  /** Vorderes Panel je Gruppe des Layouts. */
  front: Record<string, string>;
  /** Ausgeblendeter Verlauf wegen eines Ref-Klicks doch gezeigt. */
  peek: boolean;
  refreshKey: number;
  // Forge-Panels kosten API-Calls: nur nachziehen, wenn sich HEAD/Branch bewegt oder das Remote angefasst wurde.
  forgeKey: number;
  busy: string;
  error: string;
  note: string;
  // Full output of the last action when note only shows its last 2 lines.
  cmdOut: { title: string; text: string } | null;
  conflictPath: string | null;
  mergeDirty: boolean;
  jumpTo: string | null;
  /** Newest status request; older answers are dropped. */
  seq: number;
  // What dropped requests asked for, applied by the one that wins.
  force: boolean;
  remote: boolean;
};

/** Commit box of one working directory (main repo or submodule). */
export type Draft = {
  message: string;
  amend: boolean;
  /** Fuer Amend geladene Nachricht; beim Abwaehlen wieder weg, sofern unveraendert. */
  amendMsg: string;
  /** HEAD beim Anhaken von Amend, sonst leer. */
  amendHead: string;
  /** Running actions; a counter, so staging during a commit does not unlock the commit button. */
  busy: number;
  suggesting: boolean;
  error: string;
};

// Maps mit je einem $state-Objekt, wie in editor.svelte.ts.
const states = new Map<string, GitState>();
const drafts = new Map<string, Draft>();

export function gitOf(repo: string): GitState {
  const key = dirKey(repo);
  let s = states.get(key);
  if (!s) {
    const fresh = $state<GitState>({
      repo, trail: [], status: null, loadError: false, tab: "git.changes", front: {}, peek: false, refreshKey: 0, forgeKey: 0,
      busy: "", error: "", note: "", cmdOut: null, conflictPath: null, mergeDirty: false, jumpTo: null,
      seq: 0, force: false, remote: false,
    });
    states.set(key, (s = fresh));
  }
  return s;
}

export function draftOf(dir: string): Draft {
  const key = dirKey(dir);
  let d = drafts.get(key);
  if (!d) {
    const fresh = $state<Draft>({ message: "", amend: false, amendMsg: "", amendHead: "", busy: 0, suggesting: false, error: "" });
    drafts.set(key, (d = fresh));
  }
  return d;
}

/** Projekt aus der Liste oder geloescht: beim naechsten Oeffnen leer. Laufende Aktionen schreiben ins Verworfene. */
export function dropGit(repo: string) {
  const gone = dirKey(repo);
  const projects = [...states.keys()];
  for (const key of drafts.keys()) if (droppedWith(key, gone, projects)) drafts.delete(key);
  states.delete(gone);
}

export const curOf = (s: GitState) => (s.trail.length ? `${s.repo}/${s.trail.join("/")}` : s.repo);

// Nach Branchwechsel oder `deinit` bleibt der Ordner: git status meldete dort den Stand des Hauptprojekts.
// Scheitert `submodule status` selbst (eingebettetes Repo ohne .gitmodules), bleibt die Ebene.
const submoduleGone = (s: GitState) =>
  git.submodules(curOf(s).slice(0, -(s.trail.at(-1)!.length + 1))).then(
    (list) => !list.some((m) => m.path === s.trail.at(-1) && m.state !== "-"),
    () => false,
  );

/** Status neu lesen; refreshKey laesst Sidebar und Verlauf nachziehen. force = false: nur wenn HEAD sich bewegt hat. */
export async function refresh(s: GitState, force = true, remote = false) {
  const cur = curOf(s);
  const seq = ++s.seq;
  s.force ||= force;
  s.remote ||= remote;
  const [res, gone] = await Promise.all([
    git.status(cur).then(
      (status) => ({ status, error: "" }),
      (e) => ({ status: null, error: `Status: ${e}` }),
    ),
    s.trail.length ? submoduleGone(s) : false,
  ]);
  if (seq !== s.seq || cur !== curOf(s)) return;
  // Offene Merge-Entscheidungen nicht wegen eines einzelnen Fehlers verwerfen.
  if (s.trail.length && (gone || (res.error && !s.mergeDirty))) {
    // Ein Submodul, das es nicht mehr gibt: zurueck zum Projekt; die Ansicht laedt dort neu.
    if (!gone) s.error = res.error;
    s.conflictPath = null;
    s.status = null;
    s.trail = [];
    return;
  }
  const before = `${s.status?.head}|${s.status?.branch}`;
  if (res.status) {
    const { files } = res.status;
    s.status = res.status;
    // Nach Abbrechen/Fortsetzen (auch extern) steht die Datei nicht mehr im Konflikt: Editor zu, sonst zeigt er Altes.
    if (s.conflictPath && !files.some((f) => f.conflict && f.path === s.conflictPath)) s.conflictPath = null;
  } else s.error = res.error;
  s.loadError = !res.status;
  const moved = before !== `${s.status?.head}|${s.status?.branch}`;
  if (s.force || moved) s.refreshKey++;
  if (s.remote || moved) s.forgeKey++;
  s.force = s.remote = false;
}

/** Aktion mit Ladeanzeige; Ausgabe von git als Hinweis, Fehler rot. */
export async function run(s: GitState, label: string, action: () => Promise<unknown>) {
  if (s.busy) return;
  s.busy = label;
  s.error = s.note = "";
  s.cmdOut = null;
  try {
    const out = await action();
    const lines = typeof out === "string" ? out.trim().split("\n") : [];
    if (lines[0]) s.note = lines.slice(-2).join(" · ");
    if (lines.length > 2) s.cmdOut = { title: label, text: lines.join("\n") };
  } catch (e) {
    s.error = String(e);
  }
  s.busy = "";
  await refresh(s, true, ["Fetch", "Pull", "Push", "Force-Push", "Tag-Push"].includes(label));
}

/** Ladeanzeige fuer Aktionen aus Sidebar und Verlauf; Fehler und Refresh bleiben beim Aufrufer. */
export async function track<T>(s: GitState, label: string, action: () => Promise<T>): Promise<T> {
  s.busy = label;
  try {
    return await action();
  } finally {
    s.busy = "";
  }
}

/** Offener Merge-Editor mit Entscheidungen: erst nachfragen. */
export async function canLeave(repo: string) {
  const s = gitOf(repo);
  return !s.conflictPath || !s.mergeDirty || (await confirm(t("Merge-Editor schließen? Entscheidungen gehen verloren."), t("Schließen")));
}
