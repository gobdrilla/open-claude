import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FIELDS, folderFindings, parsePluginManifest, satisfies, splitPanelKey, panelKey } from "./plugins/manifest.ts";
import { CONTRIB, LINK, SETTING, TOP } from "./extensions.logic.ts";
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

// --- manifest.schema.json gegen die Pruefung -------------------------------------------------------------------------
// Ohne JSON-Schema-Validator: Feldnamen, Pflichtfelder, Grenzen und Muster werden einzeln an der Pruefung gemessen.

const schema = JSON.parse(readFileSync(new URL("../extensions/manifest.schema.json", import.meta.url), "utf8"));
const deref = (n: any): any => (n?.$ref ? { ...deref(schema.$defs[n.$ref.split("/").pop()]), ...n, $ref: undefined } : n);
/** Oberste Ebene, wie sie fuer manifestVersion 2 gilt. */
const top = (() => {
  const props = { ...schema.properties };
  for (const [k, v] of Object.entries<any>(schema.then.properties)) props[k] = { ...props[k], ...v };
  props.contributes.properties = { ...schema.properties.contributes.properties, ...schema.then.properties.contributes.properties };
  return { type: "object", required: [...schema.required, ...schema.then.required], properties: props };
})();

/** Jedes Feld des Schemas einmal. */
const full = {
  $schema: "s",
  manifestVersion: 2,
  id: "full",
  name: "Alles",
  version: "1.0.0",
  description: "d",
  author: "a",
  homepage: "h",
  main: "main.js",
  permissions: { process: true },
  engines: { atelier: "^2.0.0" },
  activationEvents: ["onStartup"],
  contributes: {
    settings: [{ key: "k", type: "string", title: "T", description: "d", default: "x", enum: [["a", "b"]], placeholder: "p", format: "regex", scope: "repo" }],
    linkProviders: [{ id: "l", title: "T", pattern: "x", prefixes: "A", url: "u" }],
    commands: [{ id: "c", title: "T", icon: "i" }],
    keybindings: [{ command: "c", key: "F5" }],
    panels: [{ id: "p", title: "T", icon: "i", area: "left" }],
    languages: [{ id: "x", title: "T", extensions: [".x"], filenames: ["X"], grammar: { path: "g.json", scopeName: "source.x", embedded: { "source.y": "y.json" } }, configuration: "c.json" }],
    viewers: [{ id: "v", title: "T", extensions: [".v"] }],
    mcpTools: [{ name: "n", description: "d", inputSchema: { type: "object" }, readOnly: true }],
    languageServers: [{ id: "s", title: "T", languages: ["x"], command: "c", args: ["a"], initializationOptions: {}, settings: {}, hint: "h" }],
  },
};

type Path = (string | number)[];
/** Alle Stellen des Schemas, die im Beispiel vorkommen (embedded und inputSchema bleiben aussen vor). */
function* nodes(node: any, path: Path = []): Generator<[Path, any]> {
  const n = deref(node);
  yield [path, n];
  if (n.items) yield* nodes(n.items, [...path, 0]);
  if (path.at(-1) === "inputSchema") return;
  for (const [k, v] of Object.entries(n.properties ?? {})) yield* nodes(v, [...path, k]);
}
const get = (o: any, path: Path) => path.reduce((x, k) => x?.[k], o);
/** Urteil der Pruefung ueber das Beispiel mit `value` an der Stelle (undefined: Feld entfernt). */
const probe = (path: Path, value: unknown) => {
  const m = structuredClone(full) as any;
  const at = path.at(-1)!;
  if (value === undefined) delete get(m, path.slice(0, -1))[at];
  else get(m, path.slice(0, -1))[at] = value;
  // Ein Kuerzel muss einen eigenen Befehl nennen: beide Seiten mitziehen.
  const p = path.join(".");
  if (p === "contributes.commands" && value === undefined) delete m.contributes.keybindings;
  if (p === "contributes.commands.0.id") m.contributes.keybindings[0].command = value;
  if (p === "contributes.keybindings.0.command") m.contributes.commands[0].id = value;
  const r = parsePluginManifest(JSON.stringify(m));
  return "error" in r ? r.error : null;
};

test("Schema: dieselben Felder wie die Pruefung", () => {
  const keys = (n: any) => Object.keys(deref(n).properties).sort();
  const same = (n: any, known: Iterable<string>, what: string) => assert.deepEqual(keys(n), [...known].sort(), what);
  same(top, [...TOP, "activationEvents"], "oben");
  same(schema.properties.contributes, CONTRIB, "v1 contributes");
  same(top.properties.contributes, FIELDS.contributes, "contributes");
  same(schema.$defs.setting, SETTING, "setting");
  same(schema.$defs.linkProvider, LINK, "linkProvider");
  const defs = { commands: "command", panels: "panel", keybindings: "keybinding", languages: "language", viewers: "viewer", mcpTools: "mcpTool", languageServers: "languageServer" } as const;
  for (const [k, def] of Object.entries(defs)) same(schema.$defs[def], FIELDS[k as keyof typeof defs], k);
  same(schema.$defs.language.properties.grammar, FIELDS.grammar, "grammar");
});

test("Schema: Pflichtfelder, Grenzen und Werte wie die Pruefung", () => {
  assert.equal(probe(["id"], "full"), null);
  for (const [path, n] of nodes(top)) {
    const where = path.join(".");
    if (path.length) assert.notEqual(get(full, path), undefined, `${where} fehlt im Beispiel`);
    for (const k of Object.keys(n.properties ?? {})) {
      if (where === "" && k === "manifestVersion") continue;
      if (path.at(-1) === "inputSchema") continue;
      assert.equal(probe([...path, k], undefined) !== null, (n.required ?? []).includes(k), `Pflicht ${where}.${k}`);
    }
    // Kuerzel haben eine eigene Syntax (checkKey).
    if (n.maxLength && where !== "contributes.keybindings.0.key") {
      assert.equal(probe(path, "a".repeat(n.maxLength)), null, `${where}: ${n.maxLength}`);
      assert.notEqual(probe(path, "a".repeat(n.maxLength + 1)), null, `${where}: ${n.maxLength + 1}`);
    }
    if (n.maxItems) {
      const one = get(full, path)[0];
      const list = (len: number) => Array.from({ length: len }, (_, i) => (typeof one === "string" ? `a${i}` : { ...one, id: `a${i}` }));
      assert.equal(probe(path, list(n.maxItems)), null, `${where}: ${n.maxItems}`);
      assert.notEqual(probe(path, list(n.maxItems + 1)), null, `${where}: ${n.maxItems + 1}`);
    }
    if (n.enum && (path.at(-1) === "area" || path.at(-1) === "scope")) {
      for (const v of n.enum) assert.equal(probe(path, v), null, `${where}: ${v}`);
      assert.notEqual(probe(path, "nope"), null, where);
    }
  }
});

test("Schema: Muster urteilen wie die Pruefung", () => {
  const samples = [
    "a", "a-b", "A", "1a", "a_b", "_a", "a.b", "a..b", "a b", 'a"b', ".png", ".a/b", "png", "x.js", "x.mjs", "./x.js", "../x.js", "/x.js", "a/b.js", "a\\b", "C:x.js", "x.txt",
    "onStartup", "onLanguage:nix", "onLanguage:", "onFoo", "*", "2", "^2", "~2.0", ">=2 <3", " ^2.0.0 ", "2.x", "abc", "1.2.3", "1.2", "1.0.0-rc.1+b", "source.nix",
    "a".repeat(32), "a".repeat(33),
  ];
  let seen = 0;
  for (const [path, n] of nodes(top)) {
    if (!n.pattern) continue;
    seen++;
    const re = new RegExp(n.pattern, "u");
    for (const s of samples) {
      const fits = re.test(s) && s.length <= (n.maxLength ?? Infinity);
      const error = probe(path, s);
      // Ein verstandener Bereich, der nicht zur API passt, ist kein Musterfehler.
      const ok = error === null || /andere Version/.test(error);
      assert.equal(ok, fits, `${path.join(".")} ${JSON.stringify(s)}: ${error}`);
    }
  }
  assert.ok(seen > 10, String(seen));
});

test("ungueltige Manifeste scheitern", () => {
  const set = (path: string, value: unknown) => [path, probe(path.split(".").map((k) => (/^\d+$/.test(k) ? +k : k)), value)] as const;
  const s = "contributes.settings.0";
  for (const [what, error] of [
    set("manifestVersion", 3), set("contributes", []), set("contributes.commands", {}), set("contributes.panels", [1]),
    set(`${s}.type`, "number"), set(`${s}.default`, true), set(`${s}.format`, "url"), set(`${s}.type`, "boolean"),
    set(`${s}`, { key: "k", type: "enum", title: "T" }), set(`${s}`, { key: "k", type: "enum", title: "T", enum: [["a"]] }),
    set("permissions", []), set("engines", "^2.0.0"), set("activationEvents", "onStartup"),
    set("contributes.viewers.0.extensions", []), set("contributes.mcpTools.0.inputSchema.type", "array"),
    set("contributes.languages.0.grammar", "g.json"), set("contributes.languages.0.grammar.embedded", { "a b": "y.json" }),
    set("contributes.languages.0.grammar.embedded", { "source.y": "../y.json" }), set("contributes.languageServers.0.languages", []),
  ])
    assert.notEqual(error, null, what);
  const v1 = { manifestVersion: 1, id: "a", name: "A", version: "1.0.0" };
  for (const patch of [{ main: "a.js" }, { permissions: { process: true } }, { id: "a".repeat(65) }, { name: "a".repeat(61) }])
    assert.ok("error" in parsePluginManifest(JSON.stringify({ ...v1, ...patch })), JSON.stringify(patch));
  assert.ok("manifest" in parsePluginManifest(JSON.stringify({ ...v1, id: "a".repeat(64), name: "a".repeat(60), permissions: [] })));
});
