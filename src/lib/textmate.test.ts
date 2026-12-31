import { test } from "node:test";
import assert from "node:assert/strict";
import { lineBreaker, tagOf } from "./plugins/tmscope.ts";
import { parseLangConfig, stripJsonc } from "./plugins/langconfig.ts";
import { declMatches, languageIdOf } from "./plugins/edits.ts";
import { parsePluginManifest } from "./plugins/manifest.ts";

test("scopes werden auf Lezer-Namen abgebildet, innerster zuerst", () => {
  const cases: [string[], string | null][] = [
    [["source.nix"], null],
    [["source.nix", "comment.line.number-sign.nix", "punctuation.definition.comment.nix"], "comment"],
    [["source.x", "string.quoted.double.x", "punctuation.definition.string.begin.x"], "string"],
    [["source.x", "string.quoted", "constant.character.escape.x"], "escape"],
    [["source.x", "string.template", "meta.embedded.line", "source.js"], null],
    [["source.x", "entity.name.function.x"], "variableName.function.definition"],
    [["source.x", "keyword.control.flow.x"], "controlKeyword"],
    [["source.x", "constant.numeric.x"], "number"],
    [["source.x", "constructor.x"], null],
  ];
  for (const [scopes, want] of cases) assert.equal(tagOf(scopes), want, scopes.join(" "));
});

test("JSONC: Kommentare und haengende Kommas weg, Strings bleiben", () => {
  assert.deepEqual(JSON.parse(stripJsonc('\uFEFF{ // a\n "u": "http://x//y", /* b */ "v": "a,}", "w": [1, 2, ], }')), { u: "http://x//y", v: "a,}", w: [1, 2] });
});

test("language-configuration: nur Brauchbares bleibt", () => {
  const c = parseLangConfig(`{
    "comments": { "lineComment": { "comment": "#" }, "blockComment": ["/*", "*/"] },
    "brackets": [["{", "}"], ["x"], 5],
    "autoClosingPairs": [["(", ")"], { "open": "\\"", "close": "\\"", "notIn": ["string"] }],
    "indentationRules": { "increaseIndentPattern": { "pattern": "\\\\{$", "flags": "i" } },
    "onEnterRules": [{ "beforeText": "^\\\\s*#", "action": { "indent": "none", "appendText": "# " } }, { "action": {} }],
    "folding": { "markers": { "start": "^#region" } }
  }`);
  assert.equal(c.line, "#");
  assert.deepEqual(c.block, ["/*", "*/"]);
  assert.deepEqual(c.brackets, [["{", "}"]]);
  assert.deepEqual(c.autoClose, [["(", ")"], ['"', '"']]);
  assert.deepEqual(c.increase, { source: "\\{$", ignoreCase: true });
  assert.equal(c.onEnter.length, 1);
  assert.equal(c.markers, undefined);
  assert.deepEqual(parseLangConfig("[]").brackets, []);
});

test("Endungen mit mehreren Punkten; deklarative Sprachen nur, wenn der Kern die Datei nicht kennt", () => {
  assert.ok(declMatches({ extensions: [".cmake.in"] }, "a/X.CMake.in"));
  assert.ok(!declMatches({ extensions: [".nix"] }, "a.nixx"));
  const own = [{ id: "mine", extensions: [".ts", ".nix"] }];
  assert.equal(languageIdOf("a.ts", [], undefined, own), "typescript");
  assert.equal(languageIdOf("a.nix", [], undefined, own), "mine");
  assert.equal(languageIdOf("a.ts", own), "mine");
});

test("Manifest: grammar und configuration nur mit Pfaden im Ordner", () => {
  const of = (extra: object) =>
    parsePluginManifest(JSON.stringify({ manifestVersion: 2, id: "a", name: "A", version: "1.0.0", engines: { atelier: "^2.0.0" }, contributes: { languages: [{ id: "nix", title: "Nix", ...extra }] } }));
  const ok = of({ extensions: [".nix"], grammar: { path: "s/n.json", scopeName: "source.nix", embedded: { "text.x": "s/x.plist" } }, configuration: "c.json" });
  assert.ok("manifest" in ok && ok.manifest.contributes.languages![0].grammar!.embedded!["text.x"] === "s/x.plist" && !ok.warnings.length);
  for (const bad of [
    { grammar: { path: "../x", scopeName: "source.x" } },
    { grammar: { path: "C:/x", scopeName: "source.x" } },
    { grammar: { path: "x", scopeName: "a b" } },
    { grammar: { path: "x", scopeName: "source.x", embedded: { a: "/etc/x" } } },
    { grammar: "x" },
    { configuration: "a\\b" },
  ])
    assert.ok("error" in of(bad), JSON.stringify(bad));
});

test("JSONC: kaputte Eingabe bleibt linear", () => {
  for (const bad of ['"\\'.repeat(80_000), '"'.repeat(160_000), "/*".repeat(80_000), ",".repeat(160_000), ", ".repeat(80_000) + "x"]) {
    const t = performance.now();
    stripJsonc(bad);
    assert.ok(performance.now() - t < 500, bad.slice(0, 8));
  }
  assert.throws(() => JSON.parse(stripJsonc('{"a":1} /* offen')));
});

test("Abschaltung: nur langsame Zeilen in Folge, die erste zaehlt nicht, ueber 1 s sofort", () => {
  const b = lineBreaker(3);
  assert.equal(b(200, true, false), false);
  for (let i = 0; i < 10; i++) assert.equal(b(50, true, false) || b(50, true, false) || b(1, false, false), false);
  assert.equal(b(50, true, false) || b(50, true, false) || b(0, false, true), false);
  assert.equal(b(50, true, false), true);
  assert.equal(lineBreaker()(1500, true, false), true);
  const alternating = lineBreaker(5, 1000, 2000);
  let lines = 0;
  while (!alternating(900, true, false) && !alternating(1, false, false) && lines < 10) lines++;
  assert.equal(lines, 3);
});
