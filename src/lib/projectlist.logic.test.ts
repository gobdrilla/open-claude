import { test } from "node:test";
import assert from "node:assert/strict";
import { bestMatch, listGroups, members } from "./projectlist.logic.ts";

const repo = (rel: string) => ({ path: "/" + rel, rel, branch: "main", last_commit: "", langs: [] });
const repos = ["web/zeta", "alpha", "web/beta", "gamma"].map(repo);
const order = { pins: ["/gamma"], extra: [], running: new Set(["/web/zeta"]) };
const paths = (q: string) => listGroups(repos, q, order).flatMap((g) => g.items.map((h) => h.repo.rel));

test("Angepinnt, dann Laufendes, dann nach Ordner; Suche filtert", () => {
  assert.deepEqual(paths(""), ["gamma", "web/zeta", "alpha", "web/beta"]);
  assert.deepEqual(paths("gam"), ["gamma"]);
});

test("Exakter vor Anfangs- vor losem Treffer, sonst die Reihenfolge", () => {
  const rows = ["web-app-pro", "api-old", "API", "apple"].map((name) => ({ key: name, name }));
  assert.equal(bestMatch(rows, "api"), "API");
  assert.equal(bestMatch(rows, "ap"), "api-old");
  assert.equal(bestMatch(rows, "pp"), "web-app-pro");
  assert.equal(bestMatch(rows, " "), undefined);
});

test("Gruppenmitglieder ohne Ordner sind markiert", () => {
  assert.deepEqual(members(["/web/beta", "C:\\dev\\weg"], repos), [
    { name: "beta", missing: false },
    { name: "weg", missing: true },
  ]);
});
