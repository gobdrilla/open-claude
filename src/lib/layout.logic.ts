// Layouts: je Ansicht (Claude, Editor, Git) ein dock-Baum, der nur sagt, WO ein Panel liegt. Sichtbarkeit und offene
// Dateien sind Arbeitszustand. Rein, ohne Laufzeit; alle Funktionen liefern neue Werte bzw. die Eingabe unveraendert.
import {
  FILES,
  PROBLEMS,
  SEARCH,
  activate,
  closePanel,
  groupOf,
  groups,
  mainGroup,
  moveTab,
  normalize,
  panelPath,
  panels,
  restore,
  showPanel,
  splitAt,
  type Area,
  type Edge,
  type Group,
  type Node,
  type PanelId,
  type Split,
} from "./dock.ts";
import { dirKey } from "./gitstore.logic.ts";
import { t } from "./i18n.ts";
import type { Store } from "./settings.ts";

export type View = "claude" | "editor" | "git";
/** hidden: ausgeblendete Git-Panels. Ein Panel, das weder im Baum noch hier steht, kommt an seinen Standardplatz. */
export type LayoutSet = { claude: Node; editor: Node; git: Node; hidden?: PanelId[] };
export type Layouts = {
  v: 1;
  rev: number;
  /** "" = Standard (steht im Code, nie in named). */
  active: string;
  named: Record<string, LayoutSet>;
  /** dirKey(repo) -> Layoutname oder "" fuer Standard. */
  projects: Record<string, string>;
};

const PANELS: Record<View, readonly PanelId[]> = {
  claude: ["term", "activity"],
  editor: [FILES, SEARCH, PROBLEMS],
  git: ["git.sidebar", "git.changes", "git.history", "git.releases", "git.ci", "git.unity"],
};
const MAIN: Partial<Record<View, PanelId>> = { claude: "term", git: "git.changes" };
const VIEWS = ["claude", "editor", "git"] as const;
const MAX_NAME = 40;
const MAX_LAYOUTS = 50;
const MAX_FILE = 64 * 1024;
const MAX_PANELS = 100;

const group = (id: string, tabs: PanelId[], main = false): Group => ({ kind: "group", id, tabs, active: tabs[0] ?? null, ...(main && { main }) });
const split = (axis: "x" | "y", children: Node[], sizes: number[]): Split => ({ kind: "split", axis, children, sizes });

/** Das heutige Aussehen: Activity rechts, Suche als Tab neben den Dateien, Probleme unter dem Editor, Git-Sidebar links. */
export function standardSet(): LayoutSet {
  return {
    claude: split("x", [group("g1", ["term"], true), group("g2", ["activity"])], [0.75, 0.25]),
    editor: split("x", [group("g1", [FILES, SEARCH]), split("y", [group("g2", [], true), group("g3", [PROBLEMS])], [0.5, 0.5])], [0.22, 0.78]),
    git: split("x", [group("g1", [PANELS.git[0]]), group("g2", PANELS.git.slice(1), true)], [0.2, 0.8]),
  };
}

/** Darf das Panel in dieser Ansicht liegen? Unbekannte IDs ja (Erweiterung aus), fremde und Dateien nein. */
const allowed = (view: View, p: PanelId) =>
  !!p &&
  p.length <= 200 &&
  !panelPath(p) &&
  !p.startsWith("file:") &&
  !(p in {}) && // "__proto__", "toString": traefen in Nachschlage-Objekten den Prototyp
  (view === "editor" || !p.startsWith("plugin:")) &&
  !VIEWS.some((v) => v !== view && PANELS[v].includes(p));

export const canHide = (view: View, p: PanelId) => view === "git" && allowed(view, p) && p !== MAIN.git;

/** Baum ohne die Panels, die `keep` ablehnt (zum Zeichnen: nur die vorhandenen). Die main-Gruppe bleibt. */
export function visible(tree: Node, keep: (p: PanelId) => boolean): Node {
  return panels(tree).reduce((n, p) => (keep(p) ? n : closePanel(n, p)), tree);
}

/** Knoten `old` durch `neu` ersetzen (veraendert den Baum!). */
function swap(root: Node, old: Node, neu: Node): Node {
  if (root === old) return neu;
  if (root.kind === "split") root.children = root.children.map((c) => swap(c, old, neu));
  return root;
}

function freeId(used: Set<string>): string {
  let n = 1;
  while (used.has(`g${n}`)) n++;
  used.add(`g${n}`);
  return `g${n}`;
}

/** Splits von der Wurzel bis zur Gruppe, mit dem Index des Kindes, das sie enthaelt. */
function pathTo(n: Node, g: Group): [Split, number][] | null {
  if (n.kind === "group") return n === g ? [] : null;
  for (let i = 0; i < n.children.length; i++) {
    const rest = pathTo(n.children[i], g);
    if (rest) return [[n, i], ...rest];
  }
  return null;
}

/** Kleinster Teilbaum, der alle Gruppen enthaelt. */
function common(n: Node, all: Group[]): Node {
  const c = n.kind === "split" && n.children.find((c) => all.every((g) => groups(c).includes(g)));
  return c ? common(c, all) : n;
}

/**
 * Ein Panel an der Stelle zeigen, die es in `template` hat, ohne die Groessen der anderen zu aendern.
 * Kennt die Vorlage es nicht (Plugin-Panel), entscheidet seine area wie bisher.
 */
export function insertLike(tree: Node, template: Node, panel: PanelId, area?: Area): Node {
  if (groupOf(tree, panel)) return activate(tree, panel);
  const tg = groupOf(template, panel);
  if (!tg) return showPanel(tree, panel, area);
  const into = (g: Group) => {
    const i = g.tabs.findIndex((x) => tg.tabs.indexOf(x) > tg.tabs.indexOf(panel));
    return moveTab(tree, panel, g.id, i < 0 ? Infinity : i);
  };
  if (tg.main) return into(mainGroup(tree));
  const mate = groups(tree).find((g) => g.tabs.some((x) => tg.tabs.includes(x)));
  if (mate) return into(mate);
  const root = normalize(tree);
  // Von innen nach aussen den naechsten Nachbarn suchen, den es im Baum gibt; der Dateibereich steht fuer main.
  for (const [s, k] of pathTo(template, tg)!.reverse()) {
    for (const after of [true, false]) {
      const idx = s.children.map((_, i) => i).filter((i) => (after ? i > k : i < k));
      const side = idx.flatMap((i) => groups(s.children[i]));
      const anchors = groups(root).filter((g) =>
        side.some((n) => (n.main && (g.main || g.tabs.some(panelPath))) || g.tabs.some((x) => n.tabs.includes(x))),
      );
      if (!anchors.length) continue;
      const node = common(root, anchors);
      const share = s.sizes[k] / idx.reduce((sum, i) => sum + s.sizes[i], s.sizes[k]);
      const neu = group(freeId(new Set(groups(root).map((g) => g.id))), [panel]);
      const axis = s.axis;
      return normalize(swap(root, node, split(axis, after ? [neu, node] : [node, neu], after ? [share, 1 - share] : [1 - share, share])));
    }
  }
  return showPanel(tree, panel, area);
}

/**
 * Vorlage auf den Editor-Baum eines Projekts anwenden: Anordnung der Vorlage, nur die bisher sichtbaren Werkzeug-Panels,
 * an ihrer main-Gruppe der Dateibaum mit all seinen Splits.
 */
export function apply(template: Node, tree: Node): Node {
  const tools = panels(tree).filter((p) => !panelPath(p));
  const files = normalize(visible(tree, (p) => !!panelPath(p)));
  const used = new Set(groups(files).map((g) => g.id));
  const build = (n: Node): Node => {
    if (n.kind === "split") return { ...n, children: n.children.map(build) };
    if (!n.main) return { ...n, id: freeId(used) };
    const g = mainGroup(files);
    g.tabs.push(...n.tabs);
    g.active ??= g.tabs[0] ?? null;
    return files;
  };
  let out = normalize(build(visible(template, (p) => tools.includes(p))));
  for (const p of tools) if (!groupOf(out, p)) out = showPanel(out, p);
  for (const { active } of groups(tree))
    if (active && !panelPath(active) && !groupOf(out, active)?.main) out = activate(out, active);
  return out;
}

/**
 * Editor-Baum eines Projekts an seine Vorlage angleichen. `applied` = Stempel der zuletzt angewandten Vorlage:
 * null = Bestandsdaten: unter Standard oder dem daraus uebernommenen Layout (migrate) gilt der Baum und wird nur gestempelt.
 * Gestempelt wird die Vorlage selbst, nicht `rev`, damit fremde Layout-Aenderungen nichts umbauen. Gerundet, weil
 * Groessen beim Neuladen in der letzten Stelle wandern koennen.
 */
export function adopt(tree: Node, template: Node, applied: string | null): { tree: Node; applied: string } {
  const stampOf = (n: Node) => JSON.stringify(n, (_, v) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v));
  const stamp = stampOf(template);
  const same = () => JSON.stringify(places(parseView(tree, "editor", []))) === JSON.stringify(places(template));
  const keep = applied === stamp || (applied === null && (stamp === stampOf(standardSet().editor) || same()));
  return { tree: keep ? tree : apply(template, tree), applied: stamp };
}

/** main folgt dem Hauptpanel, und das Terminal teilt sich nie eine Gruppe. */
function settle(tree: Node, view: View): Node {
  let out = normalize(tree);
  const main = MAIN[view];
  const home = main ? groupOf(out, main) : null;
  if (home && !home.main) {
    for (const g of groups(out)) delete g.main;
    home.main = true;
    out = normalize(out);
  }
  const term = view === "claude" ? groupOf(out, "term") : null;
  const [first, ...rest] = term?.tabs.filter((p) => p !== "term") ?? [];
  if (first) {
    out = splitAt(out, first, term!.id, "right");
    const id = groupOf(out, first)!.id;
    for (const p of rest) out = moveTab(out, p, id, Infinity);
  }
  return out;
}

/** Winzige Anteile anheben: aus 1e308 oder 5e-324 wird beim Normieren 0, daraus spaeter NaN, und der Baum waere verloren. */
function sane(n: Node): void {
  if (n.kind === "group") return;
  n.sizes = n.sizes.map((s) => (s >= 0.005 ? s : 0.01));
  n.children.forEach(sane);
}

/** Ein Ansichtsbaum aus fremden Daten: kaputt = Standard, Fehlendes an den Standardplatz. */
function parseView(raw: unknown, view: View, hidden: PanelId[]): Node {
  const std = standardSet()[view];
  let tree: Node;
  try {
    // restore() wirft unbekannte Panels hinaus, Datei-Panels kennt es immer: so prueft es hier jede ID und behaelt sie.
    const enc = (p: unknown) => (typeof p === "string" ? `file:${p}` : p);
    const wrap = (n: any): any =>
      n?.kind === "group" && Array.isArray(n.tabs)
        ? { ...n, tabs: n.tabs.map(enc), active: enc(n.active) }
        : n?.kind === "split" && Array.isArray(n.children)
          ? { ...n, children: n.children.map(wrap) }
          : n;
    tree = restore(JSON.stringify(wrap(raw) ?? null)).layout;
    // Verworfen: restore() liefert sein Standardlayout, dessen "files" kein file:-Praefix hat.
    if (!panels(tree).every(panelPath) || panels(tree).length > MAX_PANELS) return std;
  } catch {
    return std;
  }
  for (const g of groups(tree)) {
    g.tabs = g.tabs.map((p) => panelPath(p)!);
    g.active = g.active && panelPath(g.active);
  }
  sane(tree);
  tree = settle(visible(tree, (p) => allowed(view, p)), view);
  const front = groups(tree).flatMap((g) => g.active ?? []);
  for (const p of PANELS[view]) if (!hidden.includes(p) && !groupOf(tree, p)) tree = insertLike(tree, std, p);
  // insertLike aktiviert das Neue; die gespeicherten aktiven Tabs gelten weiter.
  for (const p of front) tree = activate(tree, p);
  return settle(tree, view);
}

function parseSet(raw: any): LayoutSet {
  const listed: PanelId[] = Array.isArray(raw?.hidden)
    ? [...new Set<PanelId>(raw.hidden.filter((p: unknown) => typeof p === "string" && canHide("git", p)))].slice(0, MAX_PANELS)
    : [];
  const git = parseView(raw?.git, "git", listed);
  // Steht ein Panel im Baum und in hidden, bleibt es sichtbar.
  const hidden = listed.filter((p) => !groupOf(git, p));
  return { claude: parseView(raw?.claude, "claude", []), editor: parseView(raw?.editor, "editor", []), git, ...(hidden.length && { hidden }) };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** Als Schluessel nutzbar (schliesst "__proto__", "constructor" usw. aus). */
const usable = (name: string) => !!name && name !== "Standard" && !(name in {});

export const emptyLayouts = (): Layouts => ({ v: 1, rev: 0, active: "", named: {}, projects: {} });

/** Gespeicherten Wert lesen; wirft nie. locked: aus einer neueren Version, nicht ueberschreiben. */
export function parseLayouts(raw: unknown): { layouts: Layouts; locked: boolean } {
  const out = emptyLayouts();
  if (!isObject(raw)) return { layouts: out, locked: false };
  if (Number(raw.v) > 1) return { layouts: out, locked: true };
  if (Number.isSafeInteger(raw.rev)) out.rev = raw.rev as number;
  if (isObject(raw.named))
    out.named = Object.fromEntries(
      Object.entries(raw.named).flatMap(([name, set]) => (usable(name) && isObject(set) ? [[name, parseSet(set)]] : [])),
    );
  const known = (name: unknown): name is string => typeof name === "string" && (name === "" || Object.hasOwn(out.named, name));
  if (known(raw.active)) out.active = raw.active;
  if (isObject(raw.projects))
    out.projects = Object.fromEntries(Object.entries(raw.projects).flatMap(([k, name]) => (known(name) ? [[dirKey(k), name]] : [])));
  return { layouts: out, locked: false };
}

/** Name des wirksamen Layouts: Ausnahme des Projekts, sonst das aktive, sonst "" (Standard). */
export function effectiveName(l: Layouts, repo: string | null): string {
  const own = repo === null ? undefined : l.projects[dirKey(repo)];
  if (own === "" || (own !== undefined && Object.hasOwn(l.named, own))) return own;
  return Object.hasOwn(l.named, l.active) ? l.active : "";
}

export const setOf = (l: Layouts, name: string): LayoutSet => (Object.hasOwn(l.named, name) ? l.named[name] : standardSet());
export const effective = (l: Layouts, repo: string | null): LayoutSet => setOf(l, effectiveName(l, repo));

/**
 * Panel im Layout-Editor verschieben (Menue und Ziehen). at = Kante (group null: Aussenkante der Ansicht) oder
 * Tab-Position in `group` (Infinity: ans Ende). Ein ausgeblendetes Panel wird dabei eingeblendet. Ungueltig: `set` selbst.
 */
export function movePanel(set: LayoutSet, view: View, panel: PanelId, group: string | null, at: Edge | number): LayoutSet {
  const tree = set[view];
  const target = group === null ? null : groups(tree).find((g) => g.id === group);
  if (!allowed(view, panel) || (group !== null && !target)) return set;
  let next: Node;
  if (typeof at === "number") {
    if (!target || (view === "claude" && (panel === "term" || target.tabs.includes("term")))) return set;
    next = moveTab(tree, panel, target.id, at);
  } else {
    if (target?.tabs.length === 1 && target.tabs[0] === panel) return set;
    next = splitAt(tree, panel, group, at);
  }
  return next === tree ? set : withTree(set, view, settle(next, view), panel);
}

/** Anordnung samt Tab-Reihenfolge, ohne Groessen, Gruppen-IDs und aktive Tabs. */
export const arrangement = (n: Node): string => JSON.stringify(n, (k, v) => (k === "id" || k === "sizes" || k === "active" ? undefined : v));

export type Move = { group: string | null; at: Edge | number };

/** Alle Ziele von movePanel, die die Anordnung aendern; gleiche Ergebnisse nur einmal (Aussenkanten zuerst). */
export function moves(set: LayoutSet, view: View, panel: PanelId): Move[] {
  const edges: Edge[] = ["left", "right", "top", "bottom"];
  const own = groupOf(set[view], panel);
  const i = own?.tabs.indexOf(panel) ?? -1;
  const all: Move[] = [
    ...edges.map((at) => ({ group: null, at })),
    ...groups(set[view]).flatMap((g) => [...(g === own ? [] : [{ group: g.id, at: Infinity }]), ...edges.map((at) => ({ group: g.id, at }))]),
    // Innerhalb der eigenen Gruppe eins nach vorn bzw. hinten.
    ...(own && i > 0 ? [{ group: own.id, at: i - 1 }] : []),
    ...(own && i < own.tabs.length - 1 ? [{ group: own.id, at: i + 2 }] : []),
  ];
  const seen = new Set([arrangement(set[view])]);
  return all.filter((m) => {
    const next = movePanel(set, view, panel, m.group, m.at);
    const a = arrangement(next[view]);
    if (next === set || seen.has(a)) return false;
    seen.add(a);
    return true;
  });
}

/** Set mit neuem Baum; `shown` ist danach nicht mehr ausgeblendet. */
function withTree(set: LayoutSet, view: View, tree: Node, shown?: PanelId): LayoutSet {
  const { hidden = [], ...rest } = set;
  const left = hidden.filter((p) => p !== shown);
  return { ...rest, [view]: tree, ...(left.length && { hidden: left }) };
}

export function hidePanel(set: LayoutSet, view: View, panel: PanelId): LayoutSet {
  if (!canHide(view, panel) || !groupOf(set.git, panel)) return set;
  return { ...set, git: closePanel(set.git, panel), hidden: [...(set.hidden ?? []), panel] };
}

export function showHidden(set: LayoutSet, panel: PanelId): LayoutSet {
  if (!set.hidden?.includes(panel)) return set;
  return withTree(set, "git", insertLike(set.git, standardSet().git, panel), panel);
}

/** Ein Panel an seinen Standardplatz. Plugin-Panels haben keinen: sie verlassen die Vorlage, dann gilt ihre area. */
export function resetPanel(set: LayoutSet, view: View, panel: PanelId): LayoutSet {
  if (!allowed(view, panel)) return set;
  const std = standardSet()[view];
  let tree = set[view];
  if (panel === MAIN[view]) {
    const mates = groupOf(std, panel)!.tabs;
    const mate = groups(tree).find((g) => g.tabs.some((p) => p !== panel && mates.includes(p)));
    tree = mate ? moveTab(tree, panel, mate.id, 0) : splitAt(tree, panel, null, view === "claude" ? "left" : "right");
  } else {
    tree = closePanel(tree, panel);
    if (groupOf(std, panel)) tree = insertLike(tree, std, panel);
  }
  return withTree(set, view, settle(tree, view), panel);
}

/** Warum der Name nicht geht, sonst null. `old`: beim Umbenennen der bisherige. */
export function nameError(l: Layouts, name: string, old?: string): string | null {
  if (!name.trim()) return t("Der Name darf nicht leer sein");
  if (name.length > MAX_NAME) return t("Höchstens {n} Zeichen", { n: MAX_NAME });
  if (!usable(name) || name === t("Standard") || name === t("Atelier (Standard)") || name !== name.trim() || /\p{C}/u.test(name)) return t("Dieser Name geht nicht");
  if (name !== old && Object.hasOwn(l.named, name)) return t("Diesen Namen gibt es schon");
  if (old === undefined && Object.keys(l.named).length >= MAX_LAYOUTS) return t("Höchstens {n} Layouts", { n: MAX_LAYOUTS });
  return null;
}

function uniqueName(l: Layouts, base: string): string {
  let name = base.slice(0, MAX_NAME).trim();
  for (let n = 2; Object.hasOwn(l.named, name); n++) name = `${base.slice(0, MAX_NAME - 4).trim()} ${n}`;
  return name;
}

const changed = (l: Layouts, patch: Partial<Layouts>): Layouts => ({ ...l, ...patch, rev: l.rev + 1 });
const put = (l: Layouts, name: string, set: LayoutSet) => changed(l, { named: { ...l.named, [name]: set } });

export function createLayout(l: Layouts, name: string, from: LayoutSet = setOf(l, l.active)): Layouts {
  return nameError(l, name) ? l : put(l, name, from);
}

/**
 * Geaendertes Set speichern. Standard selbst bleibt: es entsteht eine Kopie (die aktiv wird, wenn Standard aktiv war).
 * name = unter welchem Namen die Aenderung jetzt steht.
 */
export function editSet(l: Layouts, name: string, set: LayoutSet): { layouts: Layouts; name: string } {
  if (Object.hasOwn(l.named, name)) return { layouts: l.named[name] === set ? l : put(l, name, set), name };
  if (JSON.stringify(set) === JSON.stringify(standardSet()) || Object.keys(l.named).length >= MAX_LAYOUTS)
    return { layouts: l, name: "" };
  const copy = uniqueName(l, t("Mein Layout"));
  const next = put(l, copy, set);
  return { layouts: l.active === "" ? { ...next, active: copy } : next, name: copy };
}

const retarget = (l: Layouts, from: string, to: string | null) => ({
  active: l.active === from ? (to ?? "") : l.active,
  projects: Object.fromEntries(
    Object.entries(l.projects).flatMap(([k, n]) => (n !== from ? [[k, n]] : to === null ? [] : [[k, to]])),
  ),
});

export function renameLayout(l: Layouts, from: string, to: string): Layouts {
  if (from === to || !Object.hasOwn(l.named, from) || nameError(l, to, from)) return l;
  const named = Object.fromEntries(Object.entries(l.named).map(([n, set]) => [n === from ? to : n, set]));
  return changed(l, { named, ...retarget(l, from, to) });
}

/** Verweise fallen zurueck: aktiv auf Standard, Projektausnahmen entfallen. */
export function deleteLayout(l: Layouts, name: string): Layouts {
  if (!Object.hasOwn(l.named, name)) return l;
  const { [name]: _, ...named } = l.named;
  return changed(l, { named, ...retarget(l, name, null) });
}

export function setActive(l: Layouts, name: string): Layouts {
  return name === l.active || (name !== "" && !Object.hasOwn(l.named, name)) ? l : changed(l, { active: name });
}

/** name null: Projekt folgt wieder dem aktiven Layout. */
export function setProject(l: Layouts, repo: string, name: string | null): Layouts {
  const key = dirKey(repo);
  if (name !== null && name !== "" && !Object.hasOwn(l.named, name)) return l;
  if ((l.projects[key] ?? null) === name) return l;
  const { [key]: _, ...rest } = l.projects;
  return changed(l, { projects: name === null ? rest : { ...rest, [key]: name } });
}

export function exportLayout(name: string, set: LayoutSet): string {
  return JSON.stringify({ atelierLayout: 1, name: name || t("Standard"), set }, null, 2);
}

/** Datei von evtl. jemand anderem: gleiche tolerante Pruefung, dazu Groessen- und Namensgrenzen. Ueberschreibt nichts. */
export function importLayout(l: Layouts, text: string): { layouts: Layouts; name: string } | { error: string } {
  if (text.length > MAX_FILE) return { error: t("Die Datei ist zu groß") };
  const invalid = { error: t("Das ist keine Layout-Datei") };
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return invalid;
  }
  if (!isObject(file) || !isObject(file.set) || typeof file.name !== "string") return invalid;
  if (Number(file.atelierLayout) > 1) return { error: t("Die Datei stammt aus einer neueren Version von Atelier") };
  if (file.atelierLayout !== 1) return invalid;
  let base = file.name.trim();
  if (base === "Standard" || base === t("Standard")) base = t("Importiertes Layout");
  const name = uniqueName(l, base);
  const error = nameError(l, base.length > MAX_NAME ? base : name);
  return error ? { error } : { layouts: put(l, name, parseSet(file.set)), name };
}

/** Anordnung ohne Groessen, Gruppen-IDs, aktive Tabs und Tab-Reihenfolge. */
const places = (n: Node): unknown =>
  n.kind === "group" ? [!!n.main, [...n.tabs].sort()] : [n.axis, ...n.children.map(places)];

/**
 * Bestand einmalig uebernehmen: [repo, Inhalt von editor:<repo>]. Wer Werkzeug-Panels umgestellt hat, bekommt ein
 * benanntes Layout als Projektausnahme; gleiche Anordnungen teilen sich eines.
 */
export function migrate(entries: [repo: string, stored: string | null][]): Layouts {
  let out = emptyLayouts();
  const names = new Map<string, string>();
  const builtin = (n: Node) => JSON.stringify(places(visible(n, (p) => PANELS.editor.includes(p))));
  const standard = builtin(standardSet().editor);
  for (const [repo, stored] of entries) {
    let tree: unknown;
    try {
      tree = JSON.parse(stored ?? "null")?.layout;
    } catch {
      continue;
    }
    if (!tree) continue;
    // parseView wirft die Datei-Panels weg (leere Datei-Gruppen fallen zusammen) und fuellt nicht Gezeigtes auf.
    const editor = parseView(tree, "editor", []);
    if (builtin(editor) === standard) continue;
    const key = JSON.stringify(places(editor));
    let name = names.get(key);
    if (name === undefined) {
      name = uniqueName(out, `Layout ${repo.split(/[\\/]/).filter(Boolean).pop() ?? ""}`);
      names.set(key, name);
      out = put(out, name, { ...standardSet(), editor });
    }
    out = setProject(out, repo, name);
  }
  return out;
}

/** Wo das Aktivitaets-Panel im Claude-Baum liegt, vom Terminal aus gesehen. */
export function activitySide(tree: Node): "left" | "right" | "top" | "bottom" {
  if (tree.kind !== "split") return "right";
  const at = (p: PanelId) => tree.children.findIndex((c) => groupOf(c, p));
  const [term, activity] = [at("term"), at("activity")];
  if (term === activity) return activitySide(tree.children[term]);
  return tree.axis === "x" ? (activity < term ? "left" : "right") : activity < term ? "top" : "bottom";
}

/**
 * Laden aus den Einstellungen; fehlt der Schluessel, einmalig aus `entries` migrieren. `save` schreibt nicht, wenn
 * der Wert aus einer neueren Version stammt oder das Laden scheiterte: dann gilt Standard, die Datei bleibt.
 */
export async function openLayouts(store: Store, entries: () => Promise<Parameters<typeof migrate>[0]>) {
  let layouts = emptyLayouts();
  let writable = false;
  /** Warum nicht gespeichert wird. */
  let problem: "newer" | "load" | null = "load";
  try {
    const raw = await store.get("layouts");
    if (raw === undefined) {
      layouts = migrate(await entries());
      await store.set("layouts", layouts);
      writable = true;
      problem = null;
    } else {
      const parsed = parseLayouts(raw);
      layouts = parsed.layouts;
      writable = !parsed.locked;
      problem = parsed.locked ? "newer" : null;
    }
  } catch (e) {
    console.error("layouts", e);
  }
  return { layouts, problem, save: async (l: Layouts) => void (writable && (await store.set("layouts", l))) };
}
