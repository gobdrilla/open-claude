import { test } from "node:test";
import assert from "node:assert/strict";
import { projectScan } from "./scan.logic.ts";

test("projectScan: TS/Svelte/Python/C# oeffnen, Rust/Go nur starten, gedeckelt", () => {
  const files = ["a.ts", "b.svelte", "c.py", "d.cs", "e.rs", "f.go", "g.json", "h.css", "i.c", "README.md"];
  assert.deepEqual(projectScan(files), { open: ["a.ts", "b.svelte", "c.py", "d.cs"], start: ["rust", "go"], capped: 0 });
  assert.deepEqual(projectScan(["a.ts", "b.ts", "c.ts"], 2), { open: ["a.ts", "b.ts"], start: [], capped: 1 });
});
