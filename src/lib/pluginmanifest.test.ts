import { test } from "node:test";
import assert from "node:assert/strict";
import { folderFindings, parsePluginManifest, satisfies, splitPanelKey, panelKey } from "./plugins/manifest.ts";
import { checkKey, matchKey } from "./plugins/keyspec.ts";

const base = {
  manifestVersion: 2,
  id: "hello",
  name: "Hallo",
  version: "1.0.0",
  engines: { atelier: "^2.0.0" },
  main: "main.js",
  contributes: {
    commands: [{ id: "hallo", title: "Hallo" }],
    panels: [{ id: "info", title: "Info" }],
    keybindings: [{ command: "hallo", key: "Mod+Shift+K" }],
  },
};
const parse = (patch: (m: any) => void = () => {}) => {
  const m = structuredClone(base) as any;
  patch(m);
  return parsePluginManifest(JSON.stringify(m));
};
const err = (patch: (m: any) => void) => {
  const r = parse(patch);
  assert.ok("error" in r, JSON.stringify(r));
  return r.error;
};

test("v2-Manifest: gueltig, Panel-Standard area right, v1 bleibt v1", () => {
  const r = parse();
  assert.ok("manifest" in r);
  if ("manifest" in r) {
    assert.equal(r.manifest.main, "main.js");
    assert.equal(r.manifest.contributes.panels![0].area, "right");
    assert.deepEqual(r.warnings, []);
  }
  const v1 = parsePluginManifest(JSON.stringify({ manifestVersion: 1, id: "jira", name: "J", version: "1.0.0" }));
  assert.ok("manifest" in v1 && v1.manifest.manifestVersion === 1 && v1.manifest.contributes.commands === undefined);
  assert.ok("error" in parsePluginManifest("{"));
});

test("main: nur relative .js-Pfade im Ordner", () => {
  for (const bad of ["../x.js", "/x.js", "C:x.js", "a\\b.js", "./x.js", "a/../x.js", "x.txt", ""]) assert.match(err((m) => (m.main = bad)), /main/, bad);
  for (const ok of ["x.js", "dist/main.mjs", "a/b/c.js"]) assert.ok("manifest" in parse((m) => (m.main = ok)), ok);
});

test("engines: npm-Bereiche gegen API 2.0.0", () => {
  const want: [string, boolean | null][] = [
    ["^2.0.0", true], ["^2", true], ["2", true], ["2.0", true], ["2.0.0", true], ["~2.0.0", true], [">=2", true], [">=2 <3", true], ["*", true],
    ["^1", false], ["1", false], ["^2.1.0", false], ["2.1", false], ["3", false], [">=3", false], ["<2", false], [">=1 <2", false],
    ["", null], ["abc", null], ["^", null], ["1.x", null],
  ];
  for (const [range, ok] of want) assert.equal(satisfies(range), ok, range);
  assert.match(err((m) => (m.engines = { atelier: "^1" })), /andere Version/);
  assert.match(err((m) => delete m.engines), /engines/);
  assert.match(err((m) => (m.engines = { atelier: "x" })), /Versionsbereich/);
});

test("permissions.process: nur Boolean", () => {
  assert.ok("manifest" in parse((m) => (m.permissions = { process: true })));
  assert.match(err((m) => (m.permissions = { process: "yes" })), /true oder false/);
  assert.match(err((m) => (m.permissions = [])), /true oder false/);
  assert.ok("manifest" in parse((m) => (m.permissions = { process: false })));
});

test("Kuerzel: Zusatztaste Pflicht (ausser F-Tasten), Tastennamen geprueft, Kernkuerzel warnen", () => {
  const key = (k: string) => err((m) => (m.contributes.keybindings[0].key = k));
  for (const bad of ["a", "Shift+a", "Mod+", "Mod+Foo", "Hyper+A", "Mod+Mod+A", "Mod+F25"]) assert.match(key(bad), /Kürzel/, bad);
  for (const ok of ["F5", "Mod+B", "Shift+F12", "Alt+Enter", "Shift+F12"]) assert.equal(checkKey(ok), null, ok);
  const r = parse((m) => (m.contributes.keybindings[0].key = "mod+shift+p"));
  assert.ok("manifest" in r && r.warnings.some((w) => w.includes("belegt")));
  const c = parse((m) => (m.contributes.keybindings[0].key = "Ctrl+P"));
  assert.ok("manifest" in c && c.warnings.length === 1);
  assert.match(err((m) => (m.contributes.keybindings[0].command = "nix")), /kein Befehl/);
});

test("Kuerzel: System- und AltGr-Kuerzel werden abgelehnt", () => {
  for (const bad of ["Mod+C", "Mod+V", "Mod+X", "Mod+A", "Mod+Z", "Mod+Y", "Mod+Shift+Z", "Ctrl+C", "Mod+Backspace", "Mod+Delete", "Mod+ArrowLeft", "Mod+Shift+ArrowRight"])
    assert.match(checkKey(bad) ?? "", /System/, bad);
  for (const bad of ["Ctrl+Alt+Q", "Ctrl+Alt+7", "Ctrl+Alt+E", "Alt+L", "Alt+Shift+2", "Mod+Alt+Comma", "Alt+Slash"])
    assert.match(checkKey(bad) ?? "", /Alt/, bad);
  for (const ok of ["Alt+Enter", "Alt+ArrowUp", "Alt+F4", "Meta+Alt+L", "Mod+Shift+K", "Mod+Alt+Enter", "Mod+B"]) assert.equal(checkKey(ok), null, ok);
  assert.match(err((m) => (m.contributes.keybindings[0].key = "Mod+V")), /System/);
});

test("mcpTools: Name, Schema und readOnly geprueft", () => {
  const tool = { name: "zahl_1", description: "Zaehlt", inputSchema: { type: "object" }, readOnly: true };
  const r = parse((m) => (m.contributes.mcpTools = [tool]));
  assert.ok("manifest" in r && r.warnings.length === 0 && r.manifest.contributes.mcpTools![0].name === "zahl_1");
  const bad = (patch: object) => err((m) => (m.contributes.mcpTools = [{ ...tool, ...patch }]));
  for (const name of ["Gross", "a-b", "a".repeat(17), ""]) assert.match(bad({ name }), /name/, name);
  for (const inputSchema of [undefined, [], {}, { type: "string" }]) assert.match(bad({ inputSchema }), /inputSchema/);
  assert.match(bad({ readOnly: "ja" }), /readOnly/);
  assert.match(bad({ description: "x".repeat(1001) }), /description/);
  assert.match(err((m) => (m.contributes.mcpTools = [tool, tool])), /doppelt/);
});

test("unbekannte Felder warnen, doppelte ids und lange ids scheitern", () => {
  const r = parse((m) => {
    m.contributes.foo = 1;
    m.contributes.commands[0].x = 1;
    m.contributes.panels[0].y = 1;
    m.contributes.keybindings[0].z = 1;
  });
  assert.ok("manifest" in r);
  if ("manifest" in r) assert.equal(r.warnings.length, 4, r.warnings.join("|"));
  assert.match(err((m) => m.contributes.commands.push({ id: "hallo", title: "x" })), /doppelt/);
  assert.match(err((m) => (m.id = "abcdefghijklmnopq")), /16/);
});

test("matchKey: Scan-Codes, exakte Zusatztasten, Mod je nach Plattform", () => {
  const ev = (code: string, o: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({
    code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...o,
  });
  assert.ok(matchKey("Mod+Shift+V", ev("KeyV", { ctrlKey: true, shiftKey: true }), false));
  assert.ok(matchKey("Mod+Shift+V", ev("KeyV", { metaKey: true, shiftKey: true }), true));
  assert.ok(!matchKey("Mod+Shift+V", ev("KeyV", { metaKey: true, shiftKey: true }), false));
  assert.ok(!matchKey("Mod+V", ev("KeyV", { ctrlKey: true, shiftKey: true }), false), "zusaetzliche Shift-Taste passt nicht");
  assert.ok(matchKey("Alt+1", ev("Digit1", { altKey: true }), false));
  assert.ok(matchKey("F5", ev("F5"), false));
  assert.ok(!matchKey("Mod+Y", ev("KeyZ", { ctrlKey: true }), false));
});

test("splitPanelKey/panelKey", () => {
  assert.deepEqual(splitPanelKey("plugin:hello/info"), ["hello", "info"]);
  assert.deepEqual(splitPanelKey(panelKey("a", "b/c")), ["a", "b/c"]);
  for (const bad of ["files", "file:x", "plugin:", "plugin:a", "plugin:/x", "plugin:a/"]) assert.equal(splitPanelKey(bad), null, bad);
});

test("folderFindings: Ordner- und Manifestbefunde zusammen", () => {
  const ok = JSON.stringify(base);
  assert.deepEqual(folderFindings({ manifest: ok, errors: [], warnings: ["x"] }), { errors: [], warnings: ["x"] });
  assert.equal(folderFindings({ manifest: ok, errors: ["main fehlt"], warnings: [] }).errors.length, 1);
  const bad = folderFindings({ manifest: "{}", errors: ["y"], warnings: [] });
  assert.ok(bad.errors.length === 2 && bad.errors[1] === "y", bad.errors.join());
  assert.deepEqual(folderFindings({ manifest: null, errors: ["z"], warnings: [] }), { errors: ["z"], warnings: [] });
});

// Dieselben Faelle wie language_server_regeln in plugins.rs.
test("languageServers: gleiches Urteil wie Rust", () => {
  const ok = { id: "a", title: "A", languages: ["foo"], command: "nixd", args: ["--x=a b"], settings: { k: 1 }, hint: "h" };
  const r = parse((m) => (m.contributes.languageServers = [ok]));
  assert.ok(!("error" in r));
  assert.deepEqual(r.manifest.contributes.languageServers![0].args, ["--x=a b"]);
  const bad: [string, unknown][] = [["id", "a:b"], ["title", "a\u202Eb"], ["languages", []], ["languages", ["C#"]], ["command", "./x"], ["command", "C:\\x.exe"], ["command", "a b"],
    ["args", ["\n"]], ["args", ['"x"']], ["args", Array(6).fill("x".repeat(200))], ["settings", { k: "\u200B" }], ["initializationOptions", [1]], ["hint", "x".repeat(301)]];
  for (const [k, v] of bad) err((m) => (m.contributes.languageServers = [{ ...ok, [k]: v }]));
  err((m) => (m.contributes.languageServers = [ok, ok]));
});
