// Zustand des eingebauten Editors je Projekt. Lebt auf Modulebene, nicht in Komponenten: Panels werden beim
// Andocken neu gemountet und die Editor-Ansicht beim Wechsel zu Terminal/Git abgebaut, Puffer bleiben trotzdem.
// Gespeichert (localStorage "editor:<repo>", JSON, try/catch): layout, active, expanded, preview (Vorschau-Tab, kursiv). Alte Felder pin/url/wpf/lsp/noLsp werden beim Laden ignoriert.
// Ungespeicherte Inhalte ueberleben keinen Neustart der App.
import { t } from "./i18n.ts";
import { confirm } from "./confirm.svelte";
import { safeMode } from "./safemode.ts";
import { tick, untrack } from "svelte";
import type { EditorState, StateEffect } from "@codemirror/state";
import {
  FILES,
  activate,
  closePanel,
  filePanel,
  groupOf,
  groups,
  openPanel,
  panelPath,
  panels,
  reconcile,
  renamePanel,
  restore,
  type Area,
  type Layout,
  type PanelId,
  type Parked,
} from "./dock.ts";
import { KONFLIKT, fs, previewAllow } from "./files.ts";
import { moved, pushNav, under, verdict, type Spot } from "./editor.logic.ts";
import { follow, touch } from "./mru.logic.ts";
import { pushEditor } from "./ide.svelte.ts";
import { notices } from "./notices.svelte.ts";
import { hooks } from "./plugins/bus.ts";
import { adopt, apply, insertLike } from "./layout.logic.ts";
import { effective, layouts } from "./layouts.svelte.ts";

/** Platte weicht vom Puffer ab, waehrend lokale Aenderungen offen sind. */
export type Conflict = "changed" | "deleted";

export type OpenFile = {
  path: string;
  /** Aktueller Pufferinhalt (LF, ohne BOM). Nur ueber setText/reload aendern. */
  text: string;
  /** Stand der Platte beim letzten Lesen/Speichern. */
  saved: string;
  crlf: boolean;
  bom: boolean;
  /** mtime beim letzten Lesen/Speichern = `expected` fuer fs.write; null = Datei gibt es (noch) nicht. */
  mtime: number | null;
  /** text !== saved. */
  dirty: boolean;
  /** Gesetzt vom Polling oder von save (KONFLIKT); CodePane zeigt dann die Leiste. */
  conflict: Conflict | null;
  /** Zaehlt hoch, wenn text von aussen ersetzt wurde (stilles Nachladen, reload): CodePane zieht den Editor nach. */
  rev: number;
};

export type RepoEditor = {
  repo: string;
  /** Wird immer als Ganzes ersetzt (setLayout), nie veraendert. */
  layout: Layout;
  /** Stempel der Vorlage, nach der `layout` gebaut ist (adopt); null = noch keine angewandt. */
  applied: string | null;
  /** Unbekannte Panels (z. B. ausgeschaltetes Plugin) samt Gruppe; kehren zurueck, sobald sie bekannt sind. */
  parked: Parked;
  /** Geladene Dateien nach Pfad. Ein Datei-Panel ohne Eintrag hier laedt noch. */
  files: Record<string, OpenFile>;
  /** Zuletzt aktivierte Datei: Ziel von Strg+S, Markierung im Baum. Neue Dateien oeffnen in ihrer Gruppe. */
  active: string | null;
  /** File in the preview tab (italic, like VS Code): the next single click in the tree replaces it; null = none. */
  preview: string | null;
  /** Aufgeklappte Ordner im Baum. */
  expanded: string[];
  /** mtime der beobachteten Ordner ("" = Projektordner + expanded). Aendert sich ein Wert, liest der Baum den Ordner neu. */
  dirs: Record<string, number | null>;
  /** Letzter Fehler (Oeffnen, Speichern) fuer die Anzeige in EditorView; "" = keiner. */
  error: string;
  /** Zeile, die CodePane anspringen soll (Stack-Link, Testdetails); setzt es danach zurueck. */
  reveal: { path: string; line: number; col?: number } | null;
  /** Zurueck/Vor (nicht gespeichert) und die letzte Cursorstelle, die CodePane meldet. */
  back: Spot[];
  fwd: Spot[];
  at: Spot | null;
  /** Open files, most recently active first (Ctrl+Tab); not persisted. */
  recent: string[];
  /** Dateien, die ein Viewer einer Erweiterung zeigt (kein Puffer in files), mit mtime fuer das Nachladen; nicht gespeichert. */
  viewing: Record<string, number | null>;
  /** Nur abgesicherter Modus: Tabs ohne Ansicht, mit Meldung. Sie bleiben im Layout fuer den naechsten normalen Start. */
  blocked: Record<string, string>;
};

// Bewusst eine Map mit je einem eigenen $state-Objekt statt eines $state-Records: editor() wird auch aus
// $derived gerufen, und dort darf kein bestehender Zustand geschrieben werden. `count` macht isDirty() trotzdem
// reaktiv auf neue/verworfene Projekte.
const store = new Map<string, RepoEditor>();
let count = $state(0);
/** Beendet den editor_state-Push je Projekt (drop). */
const unwatch = new Map<string, () => void>();

/**
 * CodeMirror-Zustand (samt Undo-Verlauf) und Scrollposition je Datei, nur fuer CodePane. Nicht reaktiv: ein
 * $state-Proxy wuerde den EditorState zerstoeren.
 */
export type Snapshot = { state: EditorState; scroll: StateEffect<unknown> };
export const snapshots = new Map<string, Snapshot>();
export const snapKey = (repo: string, path: string) => `${repo}\n${path}`;

/** Dateien, deren fs.write gerade laeuft: das Polling saehe sonst die neue mtime vor dem Store und meldete einen Konflikt. */
const saving = new Set<string>();

/** `saved` nach "Meine behalten": gleicht nie einem Puffer (fs.read lehnt NUL ab), die Datei bleibt bis zum Speichern geaendert. */
const NEVER = "\0";

function persist(s: RepoEditor) {
  try {
    const { layout, applied, parked, active, expanded, preview } = s;
    // v = Format-Version; fehlt v, ist es Version 0 (gleiche Form, nur ohne parked).
    localStorage.setItem(`editor:${s.repo}`, JSON.stringify({ v: 1, layout, applied, parked, active, expanded, preview }));
  } catch {
    // Ohne localStorage gilt das Layout nur fuer diese Sitzung.
  }
}

/** Vorlage des Projekts nachziehen (Layout gewechselt oder geaendert). Dateien, Puffer und Undo bleiben. */
function adoptLayout(s: RepoEditor) {
  const next = adopt(s.layout, effective(s.repo).editor, s.applied);
  if (next.applied === s.applied) return;
  s.applied = next.applied;
  if (next.tree !== s.layout) {
    s.layout = next.tree;
    // Die Gruppen sind neu nummeriert: gemerkte IDs koennten jetzt eine fremde Gruppe treffen.
    for (const panel of Object.keys(s.parked)) s.parked[panel] = "";
    for (const key of [...lastGroup.keys()]) if (key.startsWith(snapKey(s.repo, ""))) lastGroup.delete(key);
  }
  persist(s);
}

/** Geparkte Panels, deren Gruppe ein Umbau (adoptLayout) unbekannt gemacht hat. */
const homeless = (parked: unknown) => Object.entries(parked ?? {}).flatMap(([panel, group]) => (group === "" ? panel : []));

/** Zurueckgekehrte Panels ohne alte Gruppe an den Platz der Vorlage, falls sie dort einen haben. */
function toTemplate(s: RepoEditor, back: PanelId[]) {
  const template = effective(s.repo).editor;
  for (const panel of back)
    if (groupOf(template, panel) && groupOf(s.layout, panel)) s.layout = insertLike(closePanel(s.layout, panel), template, panel);
}

/**
 * Datei von der Platte in den Store lesen. Gibt es den Puffer schon, wird er ersetzt (rev++), ausser er hat
 * inzwischen lokale Aenderungen und force fehlt: dann nur Konflikt melden.
 */
async function load(s: RepoEditor, path: string, force = false, read = fs.read(s.repo, path)) {
  const t = await read;
  const ready = hooks.ready?.(s.repo);
  if (ready) await ready;
  // Waehrend des Lesens geschlossen: sonst bliebe ein Puffer ohne Tab in files.
  if (store.get(s.repo) !== s || !openPaths(s).includes(path)) return;
  const f = s.files[path];
  if (f && f.dirty && !force) {
    f.conflict = "changed";
    return;
  }
  delete s.blocked[path];
  s.files[path] = {
    path,
    text: t.content,
    saved: t.content,
    crlf: t.crlf,
    bom: t.bom,
    mtime: t.mtime,
    dirty: false,
    conflict: null,
    rev: f ? f.rev + 1 : 0,
  };
  if (f) hooks.reloaded?.(s.repo, path, f.text, t.content);
  else hooks.open?.(s.repo, path);
}

/** Tab, Puffer und CodeMirror-Zustand einer Datei entfernen; active wandert zum Nachbarn. */
function forget(s: RepoEditor, path: string) {
  hooks.close?.(s.repo, path);
  delete s.viewing[path];
  delete s.blocked[path];
  const panel = filePanel(path);
  const group = groupOf(s.layout, panel)?.id;
  s.layout = closePanel(s.layout, panel);
  delete s.files[path];
  s.recent = s.recent.filter((p) => p !== path);
  snapshots.delete(snapKey(s.repo, path));
  if (s.preview === path) s.preview = null;
  if (s.active === path) {
    const next = [groups(s.layout).find((g) => g.id === group)?.active, ...panels(s.layout)].find(
      (p) => p && panelPath(p) !== null,
    );
    s.active = next ? panelPath(next) : null;
  }
}

const noViewer = (e: unknown) =>
  t("Im abgesicherten Modus nicht anzeigbar, Ansichten von Erweiterungen sind aus ({error})", { error: String(e) });

/** Pfade aller Datei-Panels, auch der noch ladenden. */
const openPaths = (s: RepoEditor) => panels(s.layout).flatMap((p) => panelPath(p) ?? []);

const name = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * Zustand des Projekts; beim ersten Aufruf aus localStorage wiederhergestellt (Layout und geparkte Panels ueber dock.restore) und
 * previewAllow(repo) gerufen. Die Datei-Panels des Layouts laden im Hintergrund; nicht lesbare werden geschlossen.
 * Das Ergebnis ist reaktiv ($state) und pro Repo immer dasselbe Objekt.
 */
/** Wie editor(), legt aber nichts an: fuer Aufraeumcode, der nach drop() laeuft. */
export const peek = (repo: string): RepoEditor | undefined => store.get(repo);

export function editor(repo: string): RepoEditor {
  const had = store.get(repo);
  if (had) return had;
  let p: Record<string, unknown> = {};
  try {
    p = JSON.parse(localStorage.getItem(`editor:${repo}`) ?? "{}") ?? {};
  } catch {
    // Kaputter oder fehlender Eintrag: Standardlayout.
  }
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  // Format v: fehlt = Version 0 (gleiche Form, nur ohne parked); wird mit dem naechsten Speichern v 1.
  const { layout, parked } = restore(p.layout ? JSON.stringify(p.layout) : null, p.parked);
  let back = homeless(p.parked).filter((panel) => !(panel in parked));
  // Ohne gespeicherten Baum gibt es nichts zu bewahren: "" passt zu keiner Vorlage.
  const applied = p.layout ? str(p.applied) : "";
  const paths = panels(layout).flatMap((x) => panelPath(x) ?? []);
  const active = str(p.active);
  const preview = str(p.preview);
  const s: RepoEditor = $state({
    repo,
    layout,
    applied,
    parked,
    files: {},
    active: active !== null && paths.includes(active) ? active : (paths[0] ?? null),
    preview: preview !== null && paths.includes(preview) ? preview : null,
    expanded: Array.isArray(p.expanded) ? p.expanded.filter((d) => typeof d === "string") : [],
    dirs: {},
    error: "",
    reveal: null,
    back: [],
    fwd: [],
    at: null,
    recent: paths,
    viewing: {},
    blocked: {},
  });
  store.set(repo, s);
  // Nicht synchron: editor() laeuft auch in $derived.
  queueMicrotask(() => {
    count++;
    if (store.get(repo) !== s) return;
    // Liest nur active/path/dirty/conflict, nicht text: Tippen pusht erst, wenn dirty umspringt.
    const off = $effect.root(() => {
      $effect(() => {
        const a = s.active;
        if (a !== null) untrack(() => {
            s.recent = touch(s.recent, a);
          });
      });
      // Laeuft noch vor dem ersten Zeichnen (Microtask), sind die Layouts da: kein sichtbarer Sprung.
      $effect(() => {
        // Bei problem ist Standard nur ein Platzhalter und darf die Anordnung des Projekts nicht ersetzen.
        if (!layouts.loaded || layouts.problem) return;
        // Nur auf die Layouts hoeren, nicht auf den Baum.
        void layouts.current;
        untrack(() => {
          adoptLayout(s);
          if (!back.length) return;
          toTemplate(s, back);
          back = [];
          persist(s);
        });
      });
      $effect(() => pushEditor(repo, { active: s.active, files: Object.values(s.files).map((f) => ({ path: f.path, dirty: f.dirty, conflict: f.conflict })) }));
    });
    unwatch.set(repo, off);
  });
  previewAllow(repo).catch(() => {});
  for (const path of paths) {
    // Viewer-Tab (Bild o. ae.): kein Puffer. Vor initPlugins kennt der Host die Viewer noch nicht, dann wird nachgezogen (resumeViews).
    if (hooks.viewerFor?.(path)) void restoreView(s, path);
    else
      load(s, path).catch((e) => {
        // Ohne Erweiterungen kommt nie eine Ansicht nach: melden statt warten, der Tab bleibt gespeichert.
        if (safeMode) {
          s.blocked[path] = noViewer(e);
          return;
        }
        // initPlugins kann zwischen Start und Fehlschlag gelaufen sein: dann den Viewer jetzt fragen.
        if (hooks.viewerFor?.(path)) void restoreView(s, path);
        else if (hooks.viewerFor) {
          forget(s, path);
          persist(s);
        } else deferred.push([s, path]);
      });
  }
  return s;
}

/**
 * Datei als Tab zeigen (laedt sie beim ersten Mal) und zur aktiven machen; line = dorthin springen. Nicht lesbare Dateien
 * (z. B. Binaerdateien, fs.read lehnt sie ab) bekommen keinen Tab; der Fehler landet in error.
 * Neue Tabs kommen in die Gruppe der aktiven Datei, sonst in die main-Gruppe (nie zum Baum).
 * preview: a new tab becomes the preview tab and takes the place of the current one (single click in the tree);
 * an already open tab keeps its kind. Without it the file's tab becomes permanent.
 */
export function open(repo: string, path: string, line?: number, col?: number, preview = false): Promise<void> {
  const s = editor(repo);
  // Datei- oder Zeilensprung: von hier geht Zurueck wieder hin.
  if (s.at && (line !== undefined || path !== s.at.path)) {
    s.back = pushNav(s.back, s.at);
    s.fwd = [];
  }
  return go(s, path, line, col, preview);
}

/** Schreibmarke in die offene Datei setzen: ein schon sichtbarer Tab wird nicht neu gebaut und nimmt den Fokus nicht von selbst. */
export async function focusCode(path: string): Promise<void> {
  await tick();
  document.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"] .cm-content`)?.focus();
}

/** Zurueck (fwd = false) bzw. Vor (true) im Sprungverlauf; false = Stapel leer. */
export function navigate(repo: string, fwd: boolean): boolean {
  const s = editor(repo);
  const spot = (fwd ? s.fwd : s.back).at(-1);
  if (!spot) return false;
  if (fwd) s.fwd = s.fwd.slice(0, -1);
  else s.back = s.back.slice(0, -1);
  if (s.at) {
    if (fwd) s.back = pushNav(s.back, s.at);
    else s.fwd = pushNav(s.fwd, s.at);
  }
  void go(s, spot.path, spot.line, spot.col);
  return true;
}

/** Von CodePane bei Cursorbewegung und Fokus: Ausgangspunkt fuer den naechsten Sprung. */
export function cursorAt(repo: string, path: string, line: number, col: number): void {
  const s = peek(repo);
  if (s) s.at = { path, line, col };
}

async function go(s: RepoEditor, path: string, line?: number, col?: number, preview = false): Promise<void> {
  s.error = "";
  // Ein Viewer einer Erweiterung gilt nur, wenn die Datei nicht schon als Text-Tab offen ist (sonst verdeckte er ungespeicherte Aenderungen).
  // Kein Puffer statt "kein Tab": ein wiederhergestellter Tab, dessen restoreView noch laeuft, bleibt so ein Viewer.
  const viewer = path in s.viewing || (!s.files[path] && !!hooks.viewerFor?.(path));
  if (viewer) {
    const [mtime] = await fs.stat(s.repo, [path]).catch(() => [null]);
    if (mtime === null) {
      s.error = t("Datei nicht gefunden: {path}", { path });
      return;
    }
    s.viewing[path] = mtime;
  }
  if (line !== undefined) s.reveal = { path, line, col };
  // A new preview tab replaces the old one only once the file could be read: an unreadable one keeps the old.
  let read: ReturnType<typeof fs.read> | undefined;
  if (preview && !viewer && !groupOf(s.layout, filePanel(path))) {
    read = fs.read(s.repo, path);
    try {
      await read;
    } catch (e) {
      s.error = safeMode ? noViewer(e) : String(e);
      return;
    }
  }
  const old = s.preview;
  const fresh = !groupOf(s.layout, filePanel(path));
  // Replaced in place (same group and position); a dirty preview stays as a normal tab.
  if (preview && fresh && old !== null && !s.files[old]?.dirty && groupOf(s.layout, filePanel(old))) {
    s.layout = renamePanel(s.layout, filePanel(old), filePanel(path));
    forget(s, old);
  }
  if (preview && fresh) s.preview = path;
  else if (!preview && s.preview === path) s.preview = null;
  s.layout = openPanel(s.layout, filePanel(path), s.active === null ? null : groupOf(s.layout, filePanel(s.active))?.id);
  s.active = path;
  persist(s);
  if (viewer || s.files[path]) return;
  try {
    await load(s, path, false, read);
  } catch (e) {
    if (safeMode) {
      s.error = noViewer(e);
      // Ein neuer Tab entfaellt; ein gespeicherter bleibt.
      if (fresh) {
        forget(s, path);
        persist(s);
      } else s.blocked[path] = s.error;
      return;
    }
    // Vor initPlugins kennt noch keiner die Viewer: vormerken statt schliessen (resumeViews entscheidet).
    if (!hooks.viewerFor) {
      deferred.push([s, path]);
      return;
    }
    forget(s, path);
    persist(s);
    s.error = String(e);
  }
}

/** Wiederhergestellter Tab (Layout aus localStorage) mit Viewer: nur den Zustand setzen; Datei weg = Tab zu. */
async function restoreView(s: RepoEditor, path: string): Promise<void> {
  const [mtime] = await fs.stat(s.repo, [path]).catch(() => [null]);
  if (store.get(s.repo) !== s || !openPaths(s).includes(path)) return;
  if (mtime === null) {
    forget(s, path);
    persist(s);
  } else s.viewing[path] = mtime;
}

/** Tabs, deren Laden vor initPlugins als Binaerdatei/Nicht-Text scheiterte: Plugins kennen erst danach ihre Viewer. */
const deferred: [RepoEditor, string][] = [];

/** Nach initPlugins: vorgemerkte Tabs mit Viewer oeffnen, die uebrigen schliessen wie bisher. */
export function resumeViews(): void {
  for (const [s, path] of deferred.splice(0)) {
    if (store.get(s.repo) !== s || !openPaths(s).includes(path) || s.files[path]) continue;
    if (hooks.viewerFor?.(path)) void restoreView(s, path);
    else {
      forget(s, path);
      persist(s);
    }
  }
}

/** Viewer-Tabs schliessen, deren Erweiterung ausgeschaltet oder entfernt wurde (sonst bliebe ein leerer Tab). */
export function pruneViewers(): void {
  for (const s of store.values())
    for (const path of Object.keys(s.viewing))
      if (!hooks.viewerFor?.(path)) {
        // Gibt es einen Text-Puffer, bleibt er mit allen Aenderungen: nur den Viewer-Zustand loeschen.
        if (s.files[path]) delete s.viewing[path];
        else forget(s, path);
        persist(s);
      }
}

/** Projekte mit offenem Editor. */
export const repos = (): string[] => [...store.keys()];

/** Tab einer Datei schliessen. Bei ungespeicherten Aenderungen erst nachfragen, ausser force. false = abgebrochen. */
export async function close(repo: string, path: string, force = false): Promise<boolean> {
  const s = editor(repo);
  if (!force && s.files[path]?.dirty) {
    const ask = t("„{name}“ hat ungespeicherte Änderungen.", { name: name(path) });
    const save = { label: t("Speichern"), run: () => saveAll(repo, path) };
    if (!(await confirm(ask, t("Verwerfen"), t("Änderungen speichern?"), { save }))) return false;
  }
  forget(s, path);
  persist(s);
  return true;
}

/** Beliebiges Panel schliessen (Docks onclose): Dateien ueber close(), die anderen direkt. false = abgebrochen. */
export async function closeTab(repo: string, panel: PanelId): Promise<boolean> {
  const path = panelPath(panel);
  if (path !== null) return close(repo, path);
  const s = editor(repo);
  const g = groupOf(s.layout, panel);
  if (g) lastGroup.set(snapKey(repo, panel), g.id);
  s.layout = closePanel(s.layout, panel);
  persist(s);
  return true;
}

/** Gruppe, in der ein Panel zuletzt lag, als es geschlossen wurde (nur diese Sitzung): reveal legt es dorthin zurueck. */
const lastGroup = new Map<string, string>();

/**
 * Speichern (path weggelassen = active). Meldet fs.write KONFLIKT, wird conflict gesetzt und nichts geschrieben.
 * force ueberschreibt die Platte. Andere Fehler landen in error. true = geschrieben.
 * Laeuft fuer die Datei schon ein Speichern, passiert nichts: ein zweites schickte dieselbe mtime und bekaeme KONFLIKT.
 */
export async function save(repo: string, path?: string, force = false): Promise<boolean> {
  const s = editor(repo);
  const p = path ?? s.active;
  const f = p === null ? undefined : s.files[p];
  if (p === null || !f) return false;
  permanent(repo, p);
  const key = snapKey(repo, p);
  if (saving.has(key)) return false;
  saving.add(key);
  try {
    await hooks.willSave?.(repo, p);
    flush(repo, p);
    const text = f.text;
    f.mtime = await fs.write(repo, p, text, f.crlf, f.bom, f.mtime, force);
    f.saved = text;
    // Waehrend des Schreibens kann weitergetippt worden sein.
    f.dirty = f.text !== text;
    f.conflict = null;
    s.error = "";
    hooks.save?.(repo, p);
    return true;
  } catch (e) {
    if (String(e) === KONFLIKT) {
      const [now] = await fs.stat(repo, [p]).catch(() => [0]);
      f.conflict = now === null ? "deleted" : "changed";
    } else s.error = String(e);
    return false;
  } finally {
    saving.delete(key);
  }
}

/**
 * Ungespeicherte Dateien speichern: eine, alle des Projekts oder (ohne repo) alle. Nichts wird ueberschrieben, was sich auf der
 * Platte geaendert hat. false = etwas blieb offen; der Hinweis ueber der Ansicht nennt Datei und Grund.
 */
export async function saveAll(repo?: string, path?: string): Promise<boolean> {
  const dirty = () =>
    (repo === undefined ? [...store.values()] : [editor(repo)]).flatMap((s) =>
      Object.values(s.files).filter((f) => f.dirty && (path === undefined || f.path === path)).map((f) => ({ s, f })),
    );
  const failed: string[] = [];
  for (const { s, f } of dirty()) {
    if (await save(s.repo, f.path)) continue;
    const why = f.conflict === "deleted" ? t("Datei wurde außerhalb gelöscht.") : f.conflict ? t("Datei wurde außerhalb geändert.") : s.error;
    failed.push(`${f.path}: ${why}`);
  }
  if (failed.length) notices.notice = t("Nicht gespeichert:") + "\n" + failed.join("\n");
  // Waehrend des Speicherns weitergetippt: auch das ist noch offen.
  return !dirty().length;
}

/** "Neu laden": Puffer verwerfen, Platte lesen, conflict loeschen, rev++. Gibt es die Datei nicht mehr, schliesst der Tab. */
export async function reload(repo: string, path: string): Promise<void> {
  const s = editor(repo);
  try {
    await load(s, path, true);
  } catch (e) {
    const [now] = await fs.stat(repo, [path]).catch(() => [0]);
    if (now === null) {
      forget(s, path);
      persist(s);
    } else s.error = String(e);
  }
}

/**
 * "Meine behalten": conflict loeschen und mtime auf den Stand der Platte setzen; das naechste Speichern ueberschreibt.
 * Die Platte weicht jetzt vom Puffer ab, auch wenn er wieder dem alten Stand gleicht: bis dahin bleibt er dirty.
 */
export async function keep(repo: string, path: string): Promise<void> {
  const s = editor(repo);
  try {
    const [now] = await fs.stat(repo, [path]);
    const f = s.files[path];
    if (!f) return;
    f.mtime = now;
    f.conflict = null;
    f.saved = NEVER;
    f.dirty = true;
  } catch (e) {
    s.error = String(e);
  }
}

/** "Vergleichen": Unified Diff Platte -> Puffer fuer DiffView. */
export function diff(repo: string, path: string): Promise<string> {
  flush(repo, path);
  return fs.diff(repo, path, editor(repo).files[path]?.text ?? "");
}

/** Setzt text und dirty. */
export function setText(repo: string, path: string, text: string): void {
  const f = editor(repo).files[path];
  if (!f) return;
  f.text = text;
  // Laenge zuerst: beim Tippen unterscheidet sie sich fast immer, der volle Vergleich entfaellt.
  f.dirty = text.length !== f.saved.length || text !== f.saved;
}

/** Zeilenumbruch (Alt+Z), global fuer alle Projekte; localStorage "editor:wrap". */
export const prefs = $state({ wrap: false, ai: true });
try {
  prefs.wrap = localStorage.getItem("editor:wrap") === "1";
  prefs.ai = localStorage.getItem("editor:ai") !== "0";
} catch {
  // Ohne localStorage: kein Umbruch, KI-Vorschlaege an.
}

export function toggleAi(): void {
  prefs.ai = !prefs.ai;
  try {
    localStorage.setItem("editor:ai", prefs.ai ? "1" : "0");
  } catch {
    // Gilt dann nur fuer diese Sitzung.
  }
}


export function toggleWrap(): void {
  prefs.wrap = !prefs.wrap;
  try {
    localStorage.setItem("editor:wrap", prefs.wrap ? "1" : "0");
  } catch {
    // Gilt dann nur fuer diese Sitzung.
  }
}

/** Ausstehende Texte aus CodePane: toString ist O(Datei), darum hoechstens einmal pro Frame. */
const pending = new Map<string, () => string>();

/**
 * Von CodePane bei jeder Aenderung: dirty sofort, text im naechsten Frame (oder frueher ueber flush). user = typed, not
 * reloaded from disk: only that makes a preview tab permanent.
 */
export function edited(repo: string, path: string, read: () => string, user = true): void {
  const s = peek(repo);
  const f = s?.files[path];
  if (!f) return;
  f.dirty = true;
  if (user && s!.preview === path) permanent(repo, path);
  const key = snapKey(repo, path);
  if (!pending.has(key)) requestAnimationFrame(() => flush(repo, path));
  pending.set(key, read);
}

/** Ausstehenden Text sofort uebernehmen; vor allem, was f.text liest und nicht warten darf (save, diff). */
export function flush(repo: string, path: string): void {
  const key = snapKey(repo, path);
  const read = pending.get(key);
  pending.delete(key);
  if (read && peek(repo)?.files[path]) setText(repo, path, read());
}

/** Layout setzen und speichern (Docks onlayout). */
export function setLayout(repo: string, layout: Layout): void {
  const s = editor(repo);
  s.layout = layout;
  persist(s);
}

/** Docks onfocus: ist das Panel eine Datei, wird sie active. */
export function focus(repo: string, panel: PanelId): void {
  const s = editor(repo);
  const path = panelPath(panel);
  // Kommt bei jedem Klick in ein Panel: nur schreiben, wenn sich etwas aendert.
  if (path === null || s.active === path) return;
  s.active = path;
  persist(s);
}

/** "files", "search" bzw. "problems" ein-/ausblenden; eingeblendet wird an der Stelle, die das Layout vorsieht. */
export function togglePanel(repo: string, panel: "files" | "search" | "problems"): void {
  const s = editor(repo);
  const g = groupOf(s.layout, panel);
  // A panel hidden behind another tab comes to the front instead of closing.
  s.layout = g
    ? g.active === panel
      ? closePanel(s.layout, panel)
      : activate(s.layout, panel)
    : insertLike(s.layout, effective(repo).editor, panel);
  persist(s);
}

/**
 * Plugin an/aus: die bekannten Panels haben sich geaendert. Layouts aller offenen Projekte nachziehen: Panels ausgeschalteter Plugins
 * verschwinden und landen in parked, die eingeschalteter kehren zurueck (ohne Neustart).
 */
export function reconcilePanels(): void {
  for (const s of store.values()) {
    const r = reconcile(s.layout, s.parked);
    if (!r.changed) continue;
    const back = homeless(s.parked).filter((panel) => !(panel in r.parked));
    s.layout = r.layout;
    s.parked = r.parked;
    toTemplate(s, back);
    persist(s);
  }
}

/** Plugin-Panel zeigen, aktivieren und fokussieren; liegt es nirgends: in die zuletzt genutzte Gruppe, falls es sie noch gibt, sonst an seinen Platz im Layout bzw. an den Rand seiner area. */
export function revealPanel(repo: string, panel: PanelId, area?: Area): void {
  const s = editor(repo);
  const last = lastGroup.get(snapKey(repo, panel));
  s.layout =
    !groupOf(s.layout, panel) && last && groups(s.layout).some((g) => g.id === last)
      ? openPanel(s.layout, panel, last)
      : insertLike(s.layout, effective(repo).editor, panel, area);
  persist(s);
  // Nach dem Rendern: das Panel (PluginPane) existiert erst dann.
  requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-plugin-pane="${CSS.escape(panel)}"]`)?.focus());
}

/** "Layout zuruecksetzen": das wirksame Layout neu anwenden und den Dateibaum zeigen; Dateien und ihre Splits bleiben. */
export function resetLayout(repo: string): void {
  const s = editor(repo);
  const template = effective(repo).editor;
  s.layout = insertLike(apply(template, s.layout), template, FILES);
  persist(s);
}

/** Ordner im Baum auf-/zuklappen und speichern. */
export function setExpanded(repo: string, dir: string, open: boolean): void {
  const s = editor(repo);
  s.expanded = s.expanded.filter((d) => d !== dir);
  if (open) s.expanded.push(dir);
  persist(s);
}

/** The preview tab of `path` becomes a normal one (edited, saved, double-clicked). */
export function permanent(repo: string, path: string): void {
  const s = peek(repo);
  if (s?.preview !== path) return;
  s.preview = null;
  persist(s);
}

/** Nach fs.rename (Datei oder Ordner): offene Dateien, Panels, active und expanded ziehen mit, Puffer bleiben. */
export function renamed(repo: string, from: string, to: string): void {
  const s = editor(repo);
  for (const old of openPaths(s)) {
    const path = moved(old, from, to);
    if (path === null) continue;
    s.layout = renamePanel(s.layout, filePanel(old), filePanel(path));
    hooks.close?.(repo, old);
    const f = s.files[old];
    if (f) {
      delete s.files[old];
      s.files[path] = { ...f, path };
      hooks.open?.(repo, path);
    }
    if (old in s.blocked) {
      s.blocked[path] = s.blocked[old];
      delete s.blocked[old];
    }
    if (old in s.viewing) {
      // Neue Endung ohne Viewer (x.png -> x.txt): als Text laden, sonst stuende ein leerer Viewer-Tab da.
      if (hooks.viewerFor?.(path)) s.viewing[path] = s.viewing[old];
      else
        void load(s, path).catch((e) => {
          forget(s, path);
          persist(s);
          s.error = String(e);
        });
      delete s.viewing[old];
    }
    // Der CodeMirror-Zustand haengt mit seinen Callbacks am alten Pfad: CodePane baut ihn aus dem Puffer neu auf.
    snapshots.delete(snapKey(repo, old));
  }
  if (s.active !== null) s.active = moved(s.active, from, to) ?? s.active;
  if (s.preview !== null) s.preview = moved(s.preview, from, to) ?? s.preview;
  s.expanded = s.expanded.map((d) => moved(d, from, to) ?? d);
  const move = (p: Spot) => ({ ...p, path: moved(p.path, from, to) ?? p.path });
  s.back = s.back.map(move);
  s.fwd = s.fwd.map(move);
  if (s.at) s.at = move(s.at);
  s.recent = follow(s.recent, from, to);
  persist(s);
}

/** Nach fs.delete (Datei oder Ordner): betroffene Tabs ohne Rueckfrage schliessen, expanded bereinigen. */
export function removed(repo: string, path: string): void {
  const s = editor(repo);
  for (const p of openPaths(s)) if (under(p, path)) forget(s, p);
  s.expanded = s.expanded.filter((d) => !under(d, path));
  persist(s);
}

/**
 * Eine Runde fs.stat ueber offene Dateien und beobachtete Ordner:
 * - Datei geaendert, ohne lokale Aenderungen: still nachladen (rev++); geloescht: Tab schliessen.
 * - Datei geaendert/geloescht mit lokalen Aenderungen: conflict setzen, Puffer bleibt unberuehrt.
 * - Ordner: dirs aktualisieren.
 * Der Baum ruft das nach eigenen Dateioperationen, damit die Anzeige sofort stimmt.
 */
export async function poll(repo: string): Promise<void> {
  const s = store.get(repo);
  if (!s) return;
  const files = Object.values(s.files).map((f) => [f.path, f.mtime] as const);
  const dirs = ["", ...s.expanded];
  const shown = Object.keys(s.viewing);
  let now: (number | null)[];
  try {
    now = await fs.stat(repo, [...files.map(([p]) => p), ...shown, ...dirs]);
  } catch {
    return; // Naechste Runde versucht es wieder.
  }
  if (store.get(repo) !== s) return;
  // Awaited at the end: Claude's tools poll first and must see the reloaded buffers.
  const loads: Promise<unknown>[] = [];
  files.forEach(([path, was], i) => {
    const f = s.files[path];
    // Inzwischen gespeichert, neu geladen oder geschlossen: der Vergleich waere veraltet.
    if (!f || f.mtime !== was || saving.has(snapKey(repo, path))) return;
    const v = verdict(f.dirty, was, now[i]);
    if (v === "reload") {
      const p = load(s, path)
        .catch((e) => (s.error = String(e)));
      loads.push(p);
    }
    else if (v === "close") {
      forget(s, path);
      persist(s);
    } else if (v !== "none") f.conflict = v;
  });
  // Viewer: Datei weg = Tab zu, geaendert = neue mtime (ViewerPane haengt den Viewer mit neuer URL neu ein).
  shown.forEach((path, i) => {
    const at = now[files.length + i];
    if (!(path in s.viewing)) return;
    if (at === null) {
      if (s.files[path]) delete s.viewing[path];
      else forget(s, path);
      persist(s);
    } else if (at !== s.viewing[path]) s.viewing[path] = at;
  });
  const next = Object.fromEntries(dirs.map((d, i) => [d, now[files.length + shown.length + i]]));
  // Nur bei Aenderung zuweisen, sonst liest der Baum alle 1,5 s umsonst neu.
  if (JSON.stringify(next) !== JSON.stringify(s.dirs)) s.dirs = next;
  await Promise.all(loads);
}

/**
 * Polling starten: sofort, dann alle 1,5 s und bei Fensterfokus. Liefert die Stopp-Funktion.
 * EditorView: $effect(() => watch(repo)).
 */
export function watch(repo: string): () => void {
  // untrack: poll liest den Store; der $effect in EditorView soll davon nicht neu starten.
  const run = () => void untrack(() => poll(repo));
  run();
  const timer = setInterval(run, 1500);
  window.addEventListener("focus", run);
  return () => {
    clearInterval(timer);
    window.removeEventListener("focus", run);
  };
}

/** Ungespeicherte Aenderungen in diesem Projekt; ohne repo: in irgendeinem. Reaktiv. */
export function isDirty(repo?: string): boolean {
  void count;
  const any = (s: RepoEditor | undefined) => !!s && Object.values(s.files).some((f) => f.dirty);
  return repo === undefined ? [...store.values()].some(any) : any(store.get(repo));
}

/**
 * Editor des Projekts schliessen (zurueck zur Liste): fragt bei ungespeicherten Aenderungen nach (confirm),
 * (ausser force), verwirft dann die Puffer; Layout und offene Tabs bleiben gespeichert. false = abgebrochen.
 * Der Wechsel zu Terminal oder Git ruft das NICHT.
 */
export async function drop(repo: string, force = false): Promise<boolean> {
  if (!store.has(repo)) return true;
  if (!force && isDirty(repo)) {
    const save = { label: t("Speichern"), run: () => saveAll(repo) };
    if (!(await confirm(t("Im Editor sind ungespeicherte Änderungen."), t("Verwerfen"), t("Änderungen speichern?"), { save }))) return false;
  }
  for (const path of Object.keys(store.get(repo)?.files ?? {})) hooks.close?.(repo, path);
  hooks.drop?.(repo);
  for (const key of [...snapshots.keys()]) if (key.startsWith(snapKey(repo, ""))) snapshots.delete(key);
  store.delete(repo);
  unwatch.get(repo)?.();
  unwatch.delete(repo);
  pushEditor(repo, null);
  previewAllow(repo, false).catch(() => {});
  count++;
  return true;
}
