import { test } from "node:test";
import assert from "node:assert/strict";
import { Text } from "@codemirror/state";
import type { Context } from "../../lib/plugins/atelier-editor";
import { setCtx } from "./host.ts";
import { editsOf, offsetAt, overlap, renameSummary } from "./position.ts";
import { fileUri, uriPath } from "./uri.ts";

test("file-URI und zurueck, Unix", () => {
  const repo = "/a/b c";
  assert.equal(fileUri(repo, "src/x y.ts"), "file:///a/b%20c/src/x%20y.ts");
  assert.equal(uriPath(repo, fileUri(repo, "src/x y.ts")), "src/x y.ts");
  assert.equal(uriPath(repo, "file:///a/b%20c2/x.ts"), null);
  assert.equal(uriPath(repo, "file:///a/b%20c"), null);
  assert.equal(uriPath(repo, "file:///a/b%20c/../x.ts"), null);
  assert.equal(uriPath(repo, "untitled:x"), null);
});

test("file-URI und zurueck, Windows mit c%3A und anderer Schreibung", () => {
  const repo = "C:\\p q\\r";
  assert.equal(fileUri(repo, "src/x.ts"), "file:///C:/p%20q/r/src/x.ts");
  assert.equal(uriPath(repo, "file:///c%3A/P%20q/r/src/X.ts"), "src/X.ts");
  assert.equal(uriPath(repo, "file:///D:/p%20q/r/x.ts"), null);
});

test("Position -> Offset, ausserhalb begrenzt", () => {
  const doc = Text.of(["😀b", "cd"]);
  assert.equal(offsetAt(doc, { line: 0, character: 2 }), 2);
  assert.equal(offsetAt(doc, { line: 0, character: 99 }), 3);
  assert.equal(offsetAt(doc, { line: 9, character: 0 }), 6);
});

test("overlap: Beruehren und Einfuegen am Rand zaehlen nicht", () => {
  assert.equal(overlap([{ from: 0, to: 5 }, { from: 2, to: 7 }]), true);
  assert.equal(overlap([{ from: 0, to: 5 }, { from: 5, to: 7 }, { from: 0, to: 0 }, { from: 0, to: 0 }]), false);
});

test("editsOf: changes, documentChanges, Datei-Operationen werfen", () => {
  setCtx({ ui: { locale: "de" } } as Context);
  const e = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "b" }];
  assert.deepEqual(editsOf(null), []);
  assert.deepEqual(editsOf({ changes: { "file:///a.ts": e } }), [{ uri: "file:///a.ts", edits: e }]);
  assert.deepEqual(editsOf({ changes: {}, documentChanges: [{ textDocument: { uri: "file:///b.ts", version: 1 }, edits: e }] }), [{ uri: "file:///b.ts", edits: e }]);
  assert.throws(() => editsOf({ documentChanges: [{ kind: "rename", oldUri: "file:///a", newUri: "file:///b" }] }), /Dateioperationen/);
});

test("renameSummary lists files with count and lines", () => {
  setCtx({ ui: { locale: "de" } } as Context);
  const repo = "/a/b";
  const at = (line: number) => ({ range: { start: { line, character: 0 }, end: { line, character: 3 } }, newText: "x" });
  const s = renameSummary(repo, [
    { uri: fileUri(repo, "z.ts"), edits: [at(3)] },
    { uri: fileUri(repo, "src/a.ts"), edits: [at(9), at(0), at(9)] },
    { uri: fileUri(repo, "empty.ts"), edits: [] },
    { uri: fileUri(repo, "many.ts"), edits: [0, 1, 2, 3, 4, 5, 6, 7, 8].map(at) },
  ]);
  assert.equal(s.count, 13);
  assert.deepEqual(s.files, [
    { name: "many.ts", detail: "9 Stellen · Zeile 1, 2, 3, 4, 5, 6, 7, 8, …" },
    { name: "src/a.ts", detail: "3 Stellen · Zeile 1, 10" },
    { name: "z.ts", detail: "1 Stelle · Zeile 4" },
  ]);
});
