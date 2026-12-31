// Claude-Sitzungen der App: Liste, aktiver Tab, Status, Titel. Geoeffnet und geschlossen werden sie in nav.svelte.ts;
// dieses Modul kennt nav nicht. Verschwindet ein Eintrag aus list, beendet der Terminal-Unmount in +page.svelte die PTY.
import { invoke } from "@tauri-apps/api/core";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { typeCommand } from "./claudecmd.ts";
import { askText, tabState, type TabState } from "./claudemode.ts";
import type { Past } from "./components/HistoryPanel.svelte";
import type { Panel } from "./components/start/SessionOverview.svelte";
import { gitOf, refresh } from "./gitstore.svelte.ts";
import { t } from "./i18n.ts";
import { notices } from "./notices.svelte.ts";
import { isFree, projects, split, type Repo } from "./projects.svelte.ts";
import { arrange, groupKey } from "./sessiontabs.logic.ts";
import { shares } from "./share.svelte.ts";
import { windowOp } from "./shell.ts";

// group/dirs: Sitzung einer Repo-Gruppe, startet in repo und kennt dirs als weitere Arbeitsordner
// guest: Einladung einer geteilten Sitzung, claude laeuft beim Host; host = dessen cwd (nach dem Verbinden).
// repo bleibt dann leer (frei), sonst hielte die App den Host-Ordner fuer ein eigenes Projekt.
// resume: earlier session this tab continues (claude --resume), from the Verlauf panel.
// mode: permission mode claude starts in after a restart from ClaudeBar.
export type Session = { id: string; repo: Repo; group?: string; dirs?: string[]; guest?: string; host?: string; resume?: string; mode?: string };

class Sessions {
  // Sessions (auch mehrere pro Projekt); die Tab-Leiste ueber dem Terminal wechselt zwischen ihnen.
  list = $state<Session[]>([]);
  /** Sitzung im Terminal; null in Liste, Editor und Git. */
  active = $state<string | null>(null);
  // Zuletzt gezeigte Sitzung je Projekt: nach Editor/Git zurueck zu genau dieser, nicht zur ersten.
  readonly lastShown = $state<Record<string, string>>({});
  // Berechtigungsmodus je Session, gelesen aus der Terminal-Fusszeile (Kopfleiste)
  readonly modes = $state<Record<string, string>>({});
  // Denk-Stufe je Session aus dem Fusszeilen-Hinweis, bis die Mod sie nach dem ersten Turn meldet
  readonly efforts = $state<Record<string, string>>({});
  // Tab-Status je Session aus dem Panel der Mod: laeuft, Rueckfrage, fertig (bis angesehen)
  readonly tabs = $state<Record<string, TabState>>({});
  // Was eine Hintergrund-Session fragt (Tool + Befehl); weg, sobald beantwortet oder Tab angesehen.
  readonly banners = $state<Record<string, string>>({});
  // Last session panel per session (context, current tool, todos) for the start page; filled by the tab poll.
  readonly panels = $state<Record<string, Panel>>({});
  // Tab order as the user arranged it (ids); groups stay by project, see sessiontabs.logic.ts.
  order = $state<string[]>([]);
  // Session title per tab (claude's /rename or automatic title), only polled for projects with 2+ tabs.
  readonly titles = $state<Record<string, string>>({});
  readonly tabGroups = $derived(arrange(this.list, this.order));
  readonly activeSession = $derived(this.list.find((s) => s.id === this.active));
  /** Projekte mit laufender Sitzung. */
  readonly running = $derived(new Set(this.list.filter((s) => !s.group).map((s) => s.repo.path)));
}
export const sessions = new Sessions();

// Projekt-Sitzung, bei mehreren die aktive. Nie eine Gruppen-Sitzung.
export const sessionOf = (p: string) => {
  const own = sessions.list.filter((s) => !s.group && s.repo.path === p);
  return own.find((s) => s.id === sessions.active) ?? own.find((s) => s.id === sessions.lastShown[p]) ?? own[0];
};

export const forget = (id: string) => (
  delete sessions.tabs[id], delete sessions.modes[id], delete sessions.efforts[id], delete sessions.banners[id], delete sessions.panels[id], delete shares[id], delete sessions.titles[id]
);

/** Project (or repo group) name, as a single tab and a group's chip show it. */
export const baseName = (s: Session) =>
  s.group ??
  (s.guest ? t("Gast: {host}", { host: s.host ? split(s.host)[1] : t("verbinde …") }) : isFree(s.repo) ? t("Ohne Projekt") : split(s.repo.rel)[1]);
/** Name for notices and the start page: with 2+ tabs in the project also the session title. */
export const label = (s: Session) => {
  const g = sessions.tabGroups.find((x) => x.key === groupKey(s));
  return g && g.list.length > 1 ? `${baseName(s)} · ${sessions.titles[s.id] ?? t("Neue Sitzung")}` : baseName(s);
};

/**
 * Tab-Status nachziehen; Rueckfrage oder fertig bei Fenster im Hintergrund: Dock-Icon huepft, Badge zaehlt Hinweise.
 * nav und openSessionTab kommen vom Aufrufer: nav.svelte.ts importiert dieses Modul, nicht umgekehrt.
 */
export function installPoll(nav: { readonly view: string; gitRepo: Repo | null; editRepo: Repo | null }, openSessionTab: (id: string) => void) {
  let badge = 0;
  // Session, die bei unfokussiertem Fenster zu fragen begann; beim Zurueckkehren aktivieren (Desktop hat keinen Klick-Callback).
  let pendingFocus: string | null = null;
  let asked = false;
  // Zuletzt gemeldete Rueckfrage je Session.
  const asks = new Map<string, string>();
  // Abgelehnt oder nicht verfuegbar: still, Banner und Dock-Huepfen bleiben.
  const notify = async (body: string) => {
    let ok = await isPermissionGranted();
    if (!ok && !asked) {
      asked = true;
      ok = (await requestPermission()) === "granted";
    }
    // Linux ohne Benachrichtigungsdienst wirft: still bleiben.
    try {
      if (ok) sendNotification({ title: t("Claude wartet auf dich"), body });
    } catch {}
  };
  const onFocus = () => {
    const s = sessions.list.find((s) => s.id === pendingFocus);
    pendingFocus = null;
    // Nicht activate: in Editor/Git-Ansicht oeffnete openTab das Repo dort statt das Terminal mit der Rueckfrage.
    if (s && sessions.tabs[s.id] === "ask") openSessionTab(s.id);
  };
  window.addEventListener("focus", onFocus);
  // Ein langsamer Durchlauf (viele Sitzungen) darf sich nicht mit dem naechsten ueberlappen.
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await poll();
    } finally {
      busy = false;
    }
  };
  // Claude (or another tool) can switch branches without the app noticing: follow .git/HEAD of the open projects.
  const followBranches = async () => {
    const open = [...sessions.list.map((s) => s.repo), nav.gitRepo, nav.editRepo].filter((r): r is Repo => !!r?.path);
    const paths = [...new Set(open.map((r) => r.path))];
    if (!paths.length) return;
    const heads = await invoke<string[]>("repo_branches", { paths }).catch(() => []);
    const now = new Map(paths.map((p, i) => [p, heads[i]]));
    let moved = false;
    for (const r of [...open, ...projects.repos]) {
      const b = now.get(r.path);
      if (b && b !== r.branch) {
        r.branch = b;
        moved ||= r.path === nav.gitRepo?.path;
      }
    }
    if (moved && nav.gitRepo) refresh(gitOf(nav.gitRepo.path), false);
  };
  const poll = async () => {
    followBranches().catch(() => {});
    const focused = document.hasFocus();
    let alert = false;
    for (const s of sessions.list) {
      const p = await invoke<Panel | null>("claude_panel", { id: s.id }).catch(() => null);
      if (!sessions.list.includes(s)) continue;
      if (p) sessions.panels[s.id] = p;
      const prev = sessions.tabs[s.id];
      const seen = focused && nav.view === "term" && s.id === sessions.active;
      const next = tabState(prev, p, seen);
      const text = next === "ask" ? askText(p?.waitingFor) : undefined;
      // Neue Rueckfrage auch ohne Statuswechsel (zweite direkt nach der ersten): Text vergleichen.
      const fresh = text !== undefined && (prev !== "ask" || text !== asks.get(s.id));
      if (text === undefined) asks.delete(s.id);
      else asks.set(s.id, text);
      if (seen || text === undefined) delete sessions.banners[s.id];
      else sessions.banners[s.id] = text;
      if (fresh && !seen && !focused) {
        pendingFocus = s.id;
        notify(`${label(s)}: ${text}`).catch(() => {});
      }
      alert ||= (fresh && !seen) || (next === "done" && prev !== "done");
      if (next !== prev) sessions.tabs[s.id] = next;
    }
    if (alert && !focused) windowOp("attention");
    const n = sessions.list.filter((s) => sessions.tabs[s.id] === "ask" || sessions.tabs[s.id] === "done").length;
    if (n !== badge) invoke("window_badge", { count: (badge = n) || null }).catch(() => {});
  };
  const timer = setInterval(tick, 1500);
  return () => (clearInterval(timer), window.removeEventListener("focus", onFocus));
}

// Titles for tabs in groups: claude's /resume data of the project folder, matched by the session id the mod reports.
export async function pollTitles() {
  for (const g of sessions.tabGroups.filter((g) => g.list.length > 1 && !g.list[0].guest)) {
    const list = await invoke<Past[]>("claude_sessions", { cwd: g.list[0].repo.path }).catch(() => null);
    if (!list) continue;
    const by = new Map(list.map((p) => [p.sid, p.title]));
    for (const s of g.list) {
      const sid = sessions.panels[s.id]?.sid;
      const title = (sid && by.get(sid)) || undefined;
      if (sessions.titles[s.id] === title) continue;
      if (title) sessions.titles[s.id] = title;
      else delete sessions.titles[s.id];
    }
  }
}

/** Earlier session from the Verlauf: a new tab with claude --resume (it joins the project's group), or /resume here. */
export function resumeSession(sid: string, here: boolean) {
  const cur = sessions.activeSession;
  if (!cur) return;
  if (here) return void typeCommand(cur.id, "resume", sid).catch((e) => (notices.notice = String(e)));
  const s = { id: crypto.randomUUID(), repo: cur.repo, group: cur.group, dirs: cur.dirs, resume: sid };
  sessions.list.push(s);
  sessions.active = s.id;
}
/** Mode Shift+Tab cannot reach (ClaudeBar): same tab, new claude with its start flag and --resume of this conversation. */
export async function restartSession(id: string, mode: string) {
  const sid = sessions.panels[id]?.sid;
  const cwd = sessions.list.find((s) => s.id === id)?.repo.path;
  if (!cwd) return;
  if (!sid) return void (notices.notice = t("Sitzung noch nicht bereit, bitte gleich nochmal"));
  // No message yet = no transcript, --resume would fail ("No conversation found"): then start fresh in that mode.
  const past = await invoke<Past[]>("claude_sessions", { cwd }).catch(() => null);
  if (!past) return void (notices.notice = t("Sitzung noch nicht bereit, bitte gleich nochmal"));
  const i = sessions.list.findIndex((s) => s.id === id);
  if (i < 0) return;
  const s = { ...sessions.list[i], id: crypto.randomUUID(), resume: past.some((p) => p.sid === sid) ? sid : undefined, mode };
  forget(id);
  // Unmounting the old Terminal closes its PTY; order keeps the tab where it was.
  sessions.list[i] = s;
  sessions.order = sessions.order.map((o) => (o === id ? s.id : o));
  if (sessions.active === id) sessions.active = s.id;
}
/** /rename in that session; claude keeps the name (also for /resume). Shown at once, confirmed by the next poll. */
export function renameSession(id: string, name: string) {
  sessions.titles[id] = name;
  typeCommand(id, "rename", name).catch((e) => (notices.notice = String(e)));
}
