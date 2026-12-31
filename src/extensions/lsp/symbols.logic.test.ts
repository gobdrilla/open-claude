import { test } from "node:test";
import assert from "node:assert/strict";
import { flatSymbols } from "./symbols.logic.ts";

test("flatSymbols: verschachtelte DocumentSymbols mit Container", () => {
  const r = (line: number, character: number) => ({ start: { line, character }, end: { line, character } });
  const syms = flatSymbols([
    {
      name: "A",
      kind: 5,
      selectionRange: r(1, 6),
      children: [{ name: "m", kind: 6, selectionRange: r(2, 2), children: [{ name: "x", kind: 13, selectionRange: r(3, 4) }] }],
    },
  ]);
  assert.deepEqual(
    syms.map((s) => [s.name, s.container, s.at.line, s.at.character]),
    [["A", "", 1, 6], ["m", "A", 2, 2], ["x", "A.m", 3, 4]],
  );
});

test("flatSymbols: SymbolInformation/WorkspaceSymbol, Range optional, null leer", () => {
  const syms = flatSymbols([
    { name: "f", kind: 12, containerName: "mod", location: { uri: "file:///a/x.rs", range: { start: { line: 4, character: 3 }, end: { line: 4, character: 4 } } } },
    { name: "g", kind: 12, location: { uri: "file:///a/y.rs" } },
  ]);
  assert.deepEqual(syms, [
    { name: "f", kind: 12, container: "mod", uri: "file:///a/x.rs", at: { line: 4, character: 3 } },
    { name: "g", kind: 12, container: "", uri: "file:///a/y.rs", at: { line: 0, character: 0 } },
  ]);
  assert.deepEqual(flatSymbols(null), []);
});
