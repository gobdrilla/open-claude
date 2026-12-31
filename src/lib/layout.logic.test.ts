import { test } from "node:test";
import assert from "node:assert/strict";
import { closePanel, defaultLayout, filePanel, groupOf, groups, mainGroup, openPanel, panels, restore, splitAt, type Edge, type Node } from "./dock.ts";
import {
  activitySide,
  openLayouts,
  adopt,
  apply,
  createLayout,
  deleteLayout,
  editSet,
  effective,
  effectiveName,
  emptyLayouts,
  exportLayout,
  hidePanel,
  importLayout,
  insertLike,
  migrate,
  movePanel,
  moves,
  nameError,
  arrangement,
  parseLayouts,
  renameLayout,
  resetPanel,
  setOf,
  setProject,
  showHidden,
  standardSet,
  type LayoutSet,
  type View,
} from "./layout.logic.ts";

const views: View[] = ["claude", "editor", "git"];
const required = {
  claude: ["term", "activity"],
  editor: ["files", "search", "problems"],
  git: ["git.sidebar", "git.changes", "git.history", "git.releases", "git.ci", "git.unity"],
};

/** Hauptbereich da, kein Panel doppelt, nichts Pflichtiges weg, Terminal allein. */
function valid(set: LayoutSet) {
  for (const view of views) {
    const tree = set[view];
    assert.equal(groups(tree).filter((g) => g.main).length, 1, `${view}: main`);
    assert.equal(new Set(panels(tree)).size, panels(tree).length, `${view}: doppelt`);
    assert.equal(new Set(groups(tree).map((g) => g.id)).size, groups(tree).length, `${view}: IDs`);
    for (const p of required[view]) assert.ok(groupOf(tree, p) || set.hidden?.includes(p), `${view}: ${p} fehlt`);
  }
  assert.deepEqual(mainGroup(set.claude).tabs, ["term"]);
  assert.ok(mainGroup(set.git).tabs.includes("git.changes"));
}

const parsed = (set: unknown) => parseLayouts({ v: 1, active: "x", named: { x: set } }).layouts;
const g = (id: string, tabs: string[], main?: true) => ({ kind: "group", id, tabs, active: tabs[0] ?? null, main });
const x = (...children: object[]) => ({ kind: "split", axis: "x", children, sizes: children.map(() => 1 / children.length) });

test("Standard ist gueltig und uebersteht Parsen unveraendert", () => {
  valid(standardSet());
  assert.deepEqual(JSON.parse(JSON.stringify(setOf(parsed(standardSet()), "x"))), JSON.parse(JSON.stringify(standardSet())));
});

test("Parsen: kaputt, fehlend, fremd, gemischt, unbekannt", () => {
  for (const bad of [{}, { claude: 1, editor: x(g("a", ["files"])), git: x(g("a", [], true), g("a", [])) }])
    valid(setOf(parsed(bad), "x"));
  const set = setOf(
    parsed({
      claude: g("g1", ["activity", "term", "git.ci"], true),
      editor: x(g("g1", ["plugin:off/p", "file:a.ts"]), g("g2", [], true)),
      git: x(g("g1", ["git.changes"]), g("g2", ["git.history"], true)),
      hidden: ["git.ci", "git.changes"],
    }),
    "x",
  );
  valid(set);
  assert.ok(groupOf(set.editor, "plugin:off/p"), "unbekanntes Panel bleibt");
  assert.ok(!panels(set.editor).some((p) => p.startsWith("file:")));
  assert.deepEqual(set.hidden, ["git.ci"]);
});

test("neuere Version: Standard und gesperrt; Namen wie __proto__ fallen weg", () => {
  assert.deepEqual(parseLayouts({ v: 2, active: "x" }), { layouts: emptyLayouts(), locked: true });
  const l = parseLayouts(JSON.parse('{"v":1,"named":{"__proto__":{},"Standard":{}},"active":"constructor"}')).layouts;
  assert.deepEqual([Object.keys(l.named), l.active, effectiveName(l, "c:/a")], [[], "", ""]);
});

test("Verschieben: jede Kombination behaelt Hauptbereich und jedes Panel einmal", () => {
  let n = 0;
  for (const view of views)
    for (const panel of [...required[view], "plugin:a/b", "file:x", "term"]) {
      const set = standardSet();
      for (const target of [null, "gX", ...groups(set[view]).map((g) => g.id)])
        for (const at of ["left", "right", "top", "bottom", 0, Infinity] as (Edge | number)[]) {
          const once = movePanel(set, view, panel, target, at);
          valid(once);
          valid(resetPanel(once, view, panel));
          // Zweiter Zug auf dem Ergebnis, damit auch verschobene main-Gruppen vorkommen.
          for (const p of required[view]) valid(resetPanel(movePanel(once, view, p, null, "bottom"), view, "term"));
          if (once !== set) n++;
        }
    }
  assert.ok(n > 50);
  const set = standardSet();
  assert.equal(movePanel(set, "claude", "activity", "g1", 0), set, "nichts zum Terminal");
  assert.equal(hidePanel(set, "git", "git.changes"), set);
  const hidden = hidePanel(set, "git", "git.releases");
  valid(hidden);
  assert.deepEqual(panels(showHidden(hidden, "git.releases").git), panels(set.git));
});

test("apply behaelt die Datei-Splits und zeigt nur die sichtbaren Werkzeuge", () => {
  let tree = openPanel(openPanel(defaultLayout(), filePanel("a")), filePanel("b"));
  tree = splitAt(tree, filePanel("b"), "g2", "right");
  tree = splitAt(tree, "problems", null, "left");
  const moved = movePanel(standardSet(), "editor", "files", null, "right").editor;
  for (const template of [standardSet().editor, moved, setOf(parsed({ editor: g("m", ["problems", "files"], true) }), "x").editor]) {
    const out = apply(template, tree);
    assert.deepEqual([...panels(out)].sort(), [...panels(tree)].sort());
    const fileGroups = (n: Node) => groups(n).map((g) => g.tabs.filter((p) => p.startsWith("file:")).join()).filter(Boolean);
    assert.deepEqual(fileGroups(out), fileGroups(tree));
    assert.equal(groups(out).filter((g) => g.main).length, 1);
  }
  assert.equal(panels(apply(moved, tree)).at(-1), "files", "files steht jetzt rechts");
  const bare = closePanel(defaultLayout(), "files");
  groups(bare).forEach((g) => Object.freeze(g.tabs));
  assert.deepEqual(apply(moved, bare), bare, "ohne Werkzeuge: unveraendert, Eingabe bleibt");
});

test("insertLike: Platz der Vorlage, andere Groessen bleiben", () => {
  const std = standardSet().editor;
  let tree: Node = closePanel(defaultLayout(), "files");
  tree = splitAt(openPanel(tree, filePanel("a")), filePanel("b"), "g2", "right");
  const before = JSON.stringify(tree);
  const withProblems = insertLike(tree, std, "problems");
  assert.ok(withProblems.kind === "split" && withProblems.axis === "y");
  assert.equal(JSON.stringify(withProblems.children[0]), before, "Dateibereich unberuehrt");
  const all = insertLike(insertLike(withProblems, std, "search"), std, "files");
  assert.deepEqual(groupOf(all, "files")!.tabs, ["files", "search"]);
  assert.equal(panels(all)[0], "files");
});

test("benannte Layouts: Referenzen folgen, fallen zurueck, Standard wird kopiert", () => {
  let l = createLayout(emptyLayouts(), "A");
  l = setProject(l, "C:\\Dev\\App", "A");
  l = renameLayout(l, "A", "B");
  assert.equal(effectiveName(l, "c:/dev/app/"), "B");
  l = deleteLayout(l, "B");
  assert.deepEqual([l.projects, effectiveName(l, "c:/dev/app")], [{}, ""]);
  const edit = editSet(l, "", movePanel(standardSet(), "claude", "activity", null, "left"));
  assert.deepEqual([edit.name, edit.layouts.active], ["Mein Layout", "Mein Layout"]);
  assert.equal(panels(effective(edit.layouts, null).claude)[0], "activity");
  assert.equal(editSet(l, "", standardSet()).layouts, l);
});

test("Export und Import", () => {
  const set = hidePanel(standardSet(), "git", "git.ci");
  const l = createLayout(emptyLayouts(), "A", set);
  const res = importLayout(l, exportLayout("A", set));
  assert.ok("layouts" in res);
  assert.equal(res.name, "A 2", "ueberschreibt nichts");
  assert.deepEqual(res.layouts.named[res.name].hidden, ["git.ci"]);
  const file = (extra: object) => JSON.stringify({ atelierLayout: 1, name: "n", set: {}, ...extra });
  for (const bad of ["x", "[]", file({ atelierLayout: 2 }), file({ name: "a".repeat(41) }), file({ name: "__proto__" }), " ".repeat(70000)])
    assert.ok("error" in importLayout(l, bad), bad.slice(0, 60));
});

test("Migration: nur Umgestelltes, gleiche Plaetze teilen ein Layout, Groessen zaehlen nicht", () => {
  const stored = (layout: Node) => JSON.stringify({ v: 1, layout });
  const std = splitAt(openPanel(defaultLayout(), filePanel("a")), "problems", "g2", "bottom");
  const moved = splitAt(std, "files", null, "right");
  const bigger = JSON.parse(JSON.stringify(moved));
  bigger.sizes = [0.5, 0.5];
  const l = migrate([
    ["c:/p/plain", stored(std)],
    ["c:/p/search-only", stored(splitAt(closePanel(defaultLayout(), "files"), "search", null, "left"))],
    ["c:/p/one", stored(moved)],
    ["c:/p/two", stored(bigger)],
    ["c:/p/broken", "{"],
    ["c:/p/none", null],
  ]);
  assert.deepEqual(Object.keys(l.named), ["Layout one"]);
  assert.deepEqual(l.projects, { "c:/p/one": "Layout one", "c:/p/two": "Layout one" });
  assert.ok(panels(l.named["Layout one"].editor).indexOf("files") > 0);
});

test("activitySide: vier Seiten, auch verschachtelt", () => {
  assert.equal(activitySide(standardSet().claude), "right");
  for (const edge of ["left", "right", "top", "bottom"] as const) {
    const set = movePanel(standardSet(), "claude", "activity", null, edge);
    assert.equal(activitySide(set.claude), edge);
  }
  const nested = parsed({ claude: x(g("a", ["plugin-los"]), { ...x(g("b", ["activity"]), g("c", ["term"], true)), axis: "y" }) });
  assert.equal(activitySide(setOf(nested, "x").claude), "top");
});

test("openLayouts: Migration nur ohne Schluessel, neuere Version und Ladefehler schreiben nie", async () => {
  const run = async (stored: unknown, fail = false) => {
    const writes: unknown[] = [];
    let migrated = 0;
    const store = {
      get: async <T>() => {
        if (fail) throw new Error("kaputt");
        return stored as T | undefined;
      },
      set: async (_: string, v: unknown) => void writes.push(v),
    };
    const { layouts, save } = await openLayouts(store, async () => (migrated++, []));
    await save({ ...layouts, rev: 7 });
    return [migrated, writes.length];
  };
  assert.deepEqual(await run(undefined), [1, 2]);
  assert.deepEqual(await run(emptyLayouts()), [0, 1]);
  assert.deepEqual(await run("Unsinn"), [0, 1]);
  assert.deepEqual(await run({ v: 2 }), [0, 0]);
  assert.deepEqual(await run(undefined, true), [0, 0]);
  const why = async (v: unknown) => (await openLayouts({ get: async <T>() => v as T, set: async () => {} }, async () => [])).problem;
  assert.deepEqual([await why({ v: 2 }), await why(emptyLayouts()), await why(undefined)], ["newer", null, null]);
});

test("adopt: Bestand nur stempeln, gleiche Vorlage laesst den Baum, neue baut um", () => {
  const tree = splitAt(openPanel(defaultLayout(), filePanel("a")), "files", null, "right");
  const std = standardSet().editor;
  const first = adopt(tree, std, null);
  assert.equal(first.tree, tree);
  const own = migrate([["c:/p/own", JSON.stringify({ layout: tree })]]).named["Layout own"].editor;
  assert.equal(adopt(tree, own, null).tree, tree, "daraus uebernommenes Layout: Groessen bleiben");
  const other = movePanel(standardSet(), "editor", "files", null, "top").editor;
  assert.equal(panels(adopt(tree, other, null).tree)[0], "files", "inzwischen gewechseltes Layout gilt");
  assert.equal(adopt(tree, std, first.applied).tree, tree);
  assert.equal(panels(adopt(tree, std, "").tree)[0], "files");
  assert.deepEqual(adopt(defaultLayout(), std, "").tree, defaultLayout(), "neues Projekt unter Standard: wie bisher");
});

test("Fremde Layouts: absurde Groessen und Prototyp-Namen richten nichts an", () => {
  const evil = parsed({
    editor: { kind: "split", axis: "x", children: [g("a", ["files", "__proto__"]), g("b", [], true)], sizes: [1e308, 1e308] },
    git: x(g("a", ["git.sidebar", "toString"]), g("b", ["git.changes", "__defineGetter__"], true)),
  });
  const set = setOf(evil, "x");
  assert.ok(!panels(set.git).some((p) => p in {}) && !panels(set.editor).some((p) => p in {}));
  const tree = apply(set.editor, openPanel(defaultLayout(), filePanel("a.ts")));
  assert.ok(panels(restore(JSON.stringify(tree)).layout).includes(filePanel("a.ts")), "offene Datei uebersteht den Neustart");
});

test("moves: nur Ziele, die die Anordnung aendern, jedes Ergebnis einmal", () => {
  const set = standardSet();
  assert.deepEqual(moves(set, "claude", "activity").map((m) => m.at), ["left", "top", "bottom"]);
  for (const [view, panel] of [["editor", "problems"], ["git", "git.history"], ["editor", "plugin:a/b"]] as const) {
    const all = moves(set, view, panel).map((m) => arrangement(movePanel(set, view, panel, m.group, m.at)[view]));
    assert.ok(all.length > 3);
    assert.equal(new Set([arrangement(set[view]), ...all]).size, all.length + 1);
  }
  assert.ok(nameError(emptyLayouts(), "Atelier (Standard)"));
});
