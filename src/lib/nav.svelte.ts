// Was gerade zu sehen ist (Liste, Terminal, Editor, Git) und alle Wege dazwischen. Welche Sitzung im Terminal steht,
// liegt als sessions.active bei den Sitzungen, weil auch sie sie setzen (Fortsetzen, Neustart).
// canLeave/drop fragen nach, bevor etwas umgestellt wird.
import { homeDir } from "@tauri-apps/api/path";
import type { RepoGroup } from "./components/GroupDialog.svelte";
import { confirm } from "./confirm.svelte";
import { members } from "./projectlist.logic.ts";
import { drop } from "./editor.svelte.ts";
import { git } from "./git.ts";
import { canLeave } from "./gitstore.svelte.ts";
import { t } from "./i18n.ts";
import { notices } from "./notices.svelte.ts";
import { isFree, projects, type Repo } from "./projects.svelte.ts";
import { skillState, syncSkills } from "./projectskills.svelte.ts";
import { forget, sessionOf, sessions } from "./sessions.svelte.ts";
import { managed } from "./skills.ts";

class Nav {
  // Git-Ansicht ueberdeckt Liste und Terminal; Terminals laufen darunter weiter.
  gitRepo = $state<Repo | null>(null);
  // Editor-Ansicht: wie Git nur gemountet, solange sie zu sehen ist; die Puffer liegen in $lib/editor.svelte.
  editRepo = $state<Repo | null>(null);
  // Group session the editor/git view was opened from: all its repos stay switchable there, Claude goes back to it.
  // Set by an $effect in +page.svelte.
  groupFrom = $state<string | null>(null);
  readonly view = $derived<"edit" | "git" | "term" | "list">(this.editRepo ? "edit" : this.gitRepo ? "git" : sessions.active ? "term" : "list");
  readonly viewRepo = $derived(this.editRepo ?? this.gitRepo ?? sessions.activeSession?.repo);
  readonly groupRepos = $derived.by(() => {
    const s = sessions.list.find((x) => x.id === this.groupFrom);
    if (!s || this.view === "term") return [];
    const list = [s.repo, ...(s.dirs ?? []).flatMap((p) => projects.repos.filter((r) => r.path === p))];
    // Opened elsewhere (Claude's open_file in another project): no stale group picker.
    return list.some((r) => r.path === this.viewRepo?.path) ? list : [];
  });
}
export const nav = new Nav();

/** Zurueck auf der Startliste; +page.svelte setzt show (Projekt markieren, Fokus ins Suchfeld). */
export const startList = { show: (_from?: string) => {} };

/** Claude ohne Projekt: laeuft im Home-Ordner, ohne Git. */
export async function launchFree(neu = false) {
  const path = await homeDir();
  await launch({ path, rel: "~", branch: "", last_commit: "", langs: [] }, neu);
}

/** Das Projekt der offenen Ansicht: Gruppe oder Repo; leer auf der Startseite und ohne Projekt. */
export function currentTarget(): { group?: RepoGroup; repo?: Repo } {
  const s = sessions.activeSession ?? (nav.groupRepos.length ? sessions.list.find((x) => x.id === nav.groupFrom) : undefined);
  const group = s?.group ? projects.repoGroups.find((g) => g.name === s.group) : undefined;
  if (group) return { group };
  const repo = s?.repo ?? nav.viewRepo;
  return repo && !isFree(repo) ? { repo } : {};
}

/** Weitere Sitzung in genau diesem Projekt; ohne Projekt eine weitere freie. */
export const launchSame = ({ group, repo } = currentTarget()) => (group ? launchGroup(group, true) : repo ? launch(repo, true) : launchFree(true));

/** Offene Session des Projekts zeigen, sonst eine neue starten. */
/** neu: weitere Sitzung im selben Projekt statt zur offenen zu wechseln. */
export async function launch(repo?: Repo, neu = false) {
  if (!repo) return;
  if (nav.gitRepo && !(await canLeave(nav.gitRepo.path))) return;
  // Vor dem Start schreiben, damit claude die Skills schon sieht; ein Fehler haelt den Start nicht auf.
  // Nie konfigurierte Projekte bleiben unberuehrt.
  if (!isFree(repo) && !sessions.running.has(repo.path) && managed(skillState.store, repo.path, repo.kind)) await syncSkills([repo.path]);
  leaveGit();
  nav.editRepo = null;
  let s = neu ? undefined : sessionOf(repo.path);
  // Eindeutig pro Seitenladung: nach einem Neuladen laufen alte PTYs evtl. noch unter "t1"
  if (!s) sessions.list.push((s = { id: crypto.randomUUID(), repo }));
  sessions.active = s.id;
}

/** Repo-Gruppe: eine Sitzung im Haupt-Repo, die anderen Repos als weitere Arbeitsordner. Offene zeigen. */
/** neu: weitere Sitzung der Gruppe statt zur offenen zu wechseln. */
export async function launchGroup(g: RepoGroup, neu = false) {
  const [main, ...rest] = g.paths.map((p) => projects.repos.find((r) => r.path === p)).filter((r) => r !== undefined);
  // Nicht still ein anderes Repo zum Haupt-Repo machen: claude startete sonst im falschen Ordner
  if (main?.path !== g.paths[0]) return void (notices.notice = t("Gruppe „{name}“: Haupt-Repo nicht gefunden ({path}).", { name: g.name, path: g.paths[0] }));
  if (nav.gitRepo && !(await canLeave(nav.gitRepo.path))) return;
  leaveGit();
  nav.editRepo = null;
  let s = neu ? undefined : sessions.list.find((s) => s.group === g.name);
  if (!s) {
    sessions.list.push((s = { id: crypto.randomUUID(), repo: main, group: g.name, dirs: rest.map((r) => r.path) }));
    const gone = members(g.paths, projects.repos).filter((m) => m.missing);
    if (gone.length) notices.notice = t("Gruppe „{name}“ ohne {missing} gestartet: Ordner nicht gefunden.", { name: g.name, missing: gone.map((m) => m.name).join(", ") });
  }
  sessions.active = s.id;
}

/** Git-Ansicht schliessen; der Branch kann sich dort geaendert haben, Liste und Titel nachziehen. */
function leaveGit() {
  const r = nav.gitRepo;
  nav.gitRepo = null;
  if (r)
    git.status(r.path).then(
      (st) => (r.branch = st.branch ?? st.head.slice(0, 7)),
      () => {},
    );
}

/** Git-Ansicht fuer das Projekt; ein laufendes Terminal bleibt im Hintergrund. */
export function openGit(repo?: Repo) {
  // Gast-Sitzung: kein Ordner auf diesem Rechner
  if (!repo?.path) return;
  sessions.active = null;
  nav.editRepo = null;
  nav.gitRepo = repo;
}

/** Genau diese Sitzung im Terminal zeigen: wie launch, ohne nach Projekt oder Gruppe aufzuloesen. */
export async function openSessionTab(id: string) {
  if (nav.gitRepo && !(await canLeave(nav.gitRepo.path))) return;
  leaveGit();
  nav.editRepo = null;
  sessions.active = id;
}

/** Editor-Ansicht fuer das Projekt; Terminal laeuft weiter, ungespeicherte Puffer bleiben beim Wechsel erhalten. */
export async function openEdit(repo?: Repo) {
  if (!repo || isFree(repo)) return;
  if (nav.gitRepo && !(await canLeave(nav.gitRepo.path))) return;
  leaveGit();
  sessions.active = null;
  nav.editRepo = repo;
}

// Title bar view switcher: fixed order, Editor/Git only where the project has a folder here.
export const VIEW_OPEN = { term: (r?: Repo) => (nav.groupFrom && nav.groupRepos.length ? openSessionTab(nav.groupFrom) : launch(r)), edit: openEdit, git: openGit } as const;
/** Views the current project offers: only Claude for the free session (home folder, no repo), git only with a folder on this machine. */
export const hasView = (v: keyof typeof VIEW_OPEN) => v === "term" || (!isFree(nav.viewRepo) && (v === "edit" || !!nav.viewRepo?.path));
/** Another repo of the group in the same view; the git view may hold back (unfinished merge etc.). */
export async function switchRepo(r: Repo) {
  if (nav.view === "git") {
    if (nav.gitRepo && !(await canLeave(nav.gitRepo.path))) return;
    leaveGit();
    openGit(r);
  } else await openEdit(r);
}

export async function back() {
  if (nav.gitRepo && !(await canLeave(nav.gitRepo.path))) return;
  // Zurueck zur Liste schliesst den Editor des Projekts: bei ungespeicherten Aenderungen fragt drop nach.
  if (nav.editRepo && !(await drop(nav.editRepo.path))) return;
  // Back on the list the project just left is selected, so Strg+D/Enter act on it and not on a stale hover.
  const from = nav.viewRepo?.path;
  nav.editRepo = null;
  sessions.active = null;
  leaveGit();
  startList.show(from);
}

/** Per Klick beenden: claude arbeitet evtl. noch, daher nachfragen. */
export async function endSession(id: string) {
  if (await confirm(t("Ein laufender claude-Prozess wird abgebrochen."), t("Sitzung beenden"), t("Sitzung beenden?"))) closeSession(id);
}

/** Geteilter Sitzung beitreten: eigener Tab, das Terminal verbindet sich zum Host. */
export async function join(ticket: string) {
  if (nav.gitRepo && !(await canLeave(nav.gitRepo.path))) return;
  leaveGit();
  nav.editRepo = null;
  const id = crypto.randomUUID();
  sessions.list.push({ id, repo: { path: "", rel: "~", branch: "", last_commit: "", langs: [] }, guest: ticket });
  sessions.active = id;
}

/** Aus der Liste nehmen; der Terminal-Unmount schliesst die PTY. */
export function closeSession(id: string) {
  forget(id);
  sessions.list = sessions.list.filter((s) => s.id !== id);
  // Wie bei Tabs ueblich zur letzten verbliebenen Session, erst ohne Session zurueck zur Liste.
  if (sessions.active === id) sessions.list.length ? (sessions.active = sessions.tabGroups.flatMap((g) => g.list).at(-1)!.id) : back();
}
