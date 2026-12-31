import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeEdits, problems, toLsp, validEdits } from "./plugins/edits.ts";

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

test("problems: nur das Projekt, Fehler zuerst, dann Pfad und Zeile", () => {
  const d = (line: number, severity?: number) => ({ range: { start: { line, character: 0 } }, severity });
  const diags = {
    "/r\nb.ts": { list: [d(5, 2), d(1), d(7, 4)] },
    "/r\na.ts": { list: [d(9, 1), d(3, 2)] },
    "/r2\na.ts": { list: [d(0, 1)] },
  };
  assert.deepEqual(
    problems(diags, "/r").map((p) => `${p.path}:${p.d.range.start.line}`),
    ["a.ts:9", "b.ts:1", "a.ts:3", "b.ts:5"],
  );
  assert.deepEqual(problems({}, "/r"), []);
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
