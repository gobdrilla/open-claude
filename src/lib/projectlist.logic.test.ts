import { test } from "node:test";
import assert from "node:assert/strict";
import { listGroups } from "./projectlist.logic.ts";

const repo = (rel: string) => ({ path: "/" + rel, rel, branch: "main", last_commit: "", langs: [] });
const repos = ["web/zeta", "alpha", "web/beta", "gamma"].map(repo);
const order = { pins: ["/gamma"], extra: [], running: new Set(["/web/zeta"]) };
const paths = (q: string) => listGroups(repos, q, order).flatMap((g) => g.items.map((h) => h.repo.rel));

test("Angepinnt, dann Laufendes, dann nach Ordner; Suche filtert", () => {
  assert.deepEqual(paths(""), ["gamma", "web/zeta", "alpha", "web/beta"]);
  assert.deepEqual(paths("gam"), ["gamma"]);
});
