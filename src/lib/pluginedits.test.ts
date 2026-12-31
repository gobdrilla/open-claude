import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeDiags, mergeEdits, toLsp, validEdits } from "./plugins/edits.ts";

test("mergeEdits: gueltige Listen werden verkettet, eine ungueltige faellt ganz weg", () => {
  const a = [{ from: 0, insert: "x" }];
  const b = [{ from: 2, to: 4, insert: "" }];
  assert.deepEqual(mergeEdits(5, [a, undefined, b]), [...a, ...b]);
  // Zweite Aenderung liegt hinter dem Text: die ganze Liste entfaellt, nicht nur die eine Aenderung.
  assert.deepEqual(mergeEdits(5, [a, [{ from: 0, insert: "y" }, { from: 9, insert: "z" }]]), a);
  assert.deepEqual(mergeEdits(5, [null, "oops" as never]), []);
});

test("mergeEdits: zwei Listener ersetzen das ganze Dokument, nur die erste Antwort gilt", () => {
  const whole = (insert: string) => [{ from: 0, to: 6, insert }];
  assert.deepEqual(mergeEdits(6, [whole("a = 1"), whole("a = 1;")]), whole("a = 1"));
});

test("mergeEdits: Ueberlappung in einer Liste verwirft sie; zwischen Antworten zaehlt schon Beruehrung", () => {
  assert.deepEqual(mergeEdits(9, [[{ from: 0, to: 5, insert: "" }, { from: 3, to: 7, insert: "" }]]), []);
  // In einer Liste darf am Rand eines Bereichs eingefuegt werden.
  assert.equal(mergeEdits(9, [[{ from: 2, to: 5, insert: "" }, { from: 5, insert: "y" }]]).length, 2);
  // Zwischen Antworten nicht: Rand, gleiche Stelle und Mitte fallen weg (sonst z. B. Leerzeile je Speichern).
  const cut = [{ from: 2, to: 5, insert: "" }];
  assert.equal(mergeEdits(9, [cut, [{ from: 2, insert: "x" }], [{ from: 5, insert: "y" }], [{ from: 3, insert: "z" }]]).length, 1);
  const nl = [{ from: 3, insert: "\n" }];
  assert.deepEqual(mergeEdits(3, [nl, nl]), nl);
  assert.deepEqual(mergeEdits(3, [[{ from: 0, to: 3, insert: "a = 1;\n" }], nl]), [{ from: 0, to: 3, insert: "a = 1;\n" }]);
  // Getrennte Bereiche bleiben beide.
  assert.equal(mergeEdits(9, [cut, [{ from: 7, insert: "w" }]]).length, 2);
});

test("validEdits: Grenzen, umgedrehte und gebrochene Bereiche", () => {
  assert.ok(validEdits(3, [{ from: 3, insert: "" }]));
  assert.ok(!validEdits(3, [{ from: 2, to: 1, insert: "" }]));
  assert.ok(!validEdits(3, [{ from: -1, insert: "" }]));
  assert.ok(!validEdits(3, [{ from: 0.5, insert: "" }]));
});

test("mergeDiags: Quellen derselben Datei werden verkettet, die Originale bleiben unveraendert", () => {
  const d = (message: string) => toLsp({ line: 2, col: 3, severity: "warning", message }, "p");
  const lsp = { "r\na.ts": { doc: null, list: [d("lsp")] }, "r\nb.ts": { doc: null, list: [d("nur lsp")] } };
  const plugin = { "r\na.ts": { list: [d("plugin")] }, "r\nc.ts": { list: [d("nur plugin")] } };
  const m = mergeDiags(lsp, plugin);
  assert.deepEqual(m["r\na.ts"].list.map((x) => x.message), ["lsp", "plugin"]);
  assert.deepEqual(Object.keys(m).sort(), ["r\na.ts", "r\nb.ts", "r\nc.ts"]);
  assert.equal(lsp["r\na.ts"].list.length, 1);
});

test("toLsp: ab 1 wird ab 0, ohne Ende bis Zeilenende", () => {
  const x = toLsp({ line: 1, col: 1, severity: "error", message: "m" }, "p");
  assert.deepEqual(x.range.start, { line: 0, character: 0 });
  assert.ok(x.range.end.character > 1e6);
  assert.equal(x.severity, 1);
  assert.equal(x.source, "p");
});

test("toLsp: code bleibt, command wird zum Knopf mit der Erweiterung", () => {
  const d = toLsp({ line: 1, col: 1, severity: "error", message: "x", code: 2304, command: "fix" }, "p");
  assert.equal(d.code, 2304);
  assert.deepEqual(d.fix, { plugin: "p", command: "fix" });
  assert.ok(!("fix" in toLsp({ line: 1, col: 1, severity: "error", message: "x" }, "p")));
});
