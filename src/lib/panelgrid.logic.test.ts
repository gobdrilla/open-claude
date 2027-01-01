import assert from "node:assert/strict";
import test from "node:test";
import { groups } from "./dock.ts";
import { standardSet, movePanel } from "./layout.logic.ts";
import { place } from "./panelgrid.logic.ts";

const none = () => 0;

test("Standard: Sidebar wie bisher, auch gedeckelt und im schmalen Fenster", () => {
  const tree = standardSet().git;
  const wide = place(tree, 1200, 600, none);
  assert.deepEqual(wide.cells.map((c) => [c.x, c.w]), [[0, 240], [240, 960]]);
  assert.equal(wide.handles[0].key, "git.side");
  assert.equal(wide.handles[0].limit, 480);
  assert.equal(place(tree, 1200, 600, () => 480).cells[0].w, 300);
  // Mindestfenster: die Sidebar geht auf 160, main bekommt den Rest. Ab 600 px bleibt sie bei 240.
  assert.equal(place(tree, 504, 400, none).cells[0].w, 160);
  assert.equal(place(tree, 884, 500, none).cells[0].w, 240);
});

test("Drei Spalten bei 900 px: nichts ragt hinaus, main bleibt breit genug", () => {
  const set = movePanel(standardSet(), "git", "git.history", "g2", "right");
  const { cells } = place(set.git, 884, 500, none);
  assert.equal(cells.length, 3);
  assert.equal(cells.reduce((a, c) => a + c.w, 0), 884);
  assert.ok(cells.find((c) => c.group.main)!.w >= 390);
});

test("Verschachtelt: jede Trennlinie hat ihren eigenen Schluessel", () => {
  let set = movePanel(standardSet(), "git", "git.releases", null, "top");
  const of = (p: string) => groups(set.git).find((g) => g.tabs.includes(p))!.id;
  set = movePanel(set, "git", "git.ci", of("git.releases"), "left");
  set = movePanel(set, "git", "git.unity", of("git.ci"), "bottom");
  const keys = place(set.git, 1200, 700, none).handles.map((h) => h.key);
  assert.equal(keys.length, 4);
  assert.equal(new Set(keys).size, 4);
});

test("Verschachtelt: die Sidebar wird neben einem Nachbarn im selben Zweig nicht zerdrueckt", () => {
  let set = movePanel(standardSet(), "git", "git.releases", "g1", "bottom");
  set = movePanel(set, "git", "git.history", groups(set.git).find((g) => g.tabs.includes("git.sidebar"))!.id, "right");
  for (const stored of [none, () => 1, () => 9999]) {
    const w = (p: string) => place(set.git, 1264, 600, stored).cells.find((c) => c.group.tabs.includes(p))!.w;
    assert.ok(w("git.sidebar") >= 160 && w("git.history") >= 240 && w("git.changes") >= 240);
  }
});
