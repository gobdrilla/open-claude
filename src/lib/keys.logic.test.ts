import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMANDS, buildKeymap, command, commandName, conflicts, fixedInCode, keyLabel, keyLabels, keyPair, keyRange, parseKeys, shadowed, type KeyEvent } from "./keys.logic.ts";

type Mod = "ctrl" | "meta" | "alt" | "shift" | "altgr";
const ev = (key: string, code: string, ...m: Mod[]): KeyEvent => ({
  key,
  code,
  ctrlKey: m.includes("ctrl") || m.includes("altgr"),
  metaKey: m.includes("meta"),
  altKey: m.includes("alt") || m.includes("altgr"),
  shiftKey: m.includes("shift"),
  getModifierState: (s) => s === "AltGraph" && m.includes("altgr"),
});
const std = buildKeymap([], [], false);
const user = (json: unknown, mac = false, plugins: { command: string; key: string }[] = []) => {
  const { rules, errors } = parseKeys(JSON.stringify(json), mac);
  assert.deepEqual(errors, []);
  return buildKeymap(rules, plugins, mac);
};

test("Abgleich: Layout nach e.key, Ziffern nach e.code, AltGr nie", () => {
  // QWERTZ: Strg+/ ist Strg+Umschalt+7
  assert.equal(command(std, ev("/", "Digit7", "ctrl", "shift"), "app"), "help.toggle");
  // QWERTZ: die Z-Taste liegt auf KeyY
  const z = user([{ key: "Alt+Z", command: "git.push" }]);
  assert.equal(command(z, ev("z", "KeyY", "alt"), "git"), "git.push");
  assert.equal(command(z, ev("y", "KeyZ", "alt"), "git"), null);
  // AZERTY: Strg+1 liefert "&"
  assert.equal(command(std, ev("&", "Digit1", "ctrl"), "global"), "view.claude");
  assert.equal(command(std, ev("1", "Digit1", "alt"), "list"), "start.open1");
  assert.equal(command(std, ev("1", "Digit1", "alt"), "git"), "git.changes");
  assert.equal(command(std, ev("Enter", "NumpadEnter", "ctrl"), "git"), "git.commit");
  assert.equal(command(std, ev("_", "Slash", "ctrl", "shift"), "code"), "editor.forward");
  const all = user([{ key: "Mod+Q", command: "git.push" }]);
  for (const [key, code] of [["@", "KeyQ"], ["{", "Digit7"], ["€", "KeyE"], ["~", "BracketRight"]])
    assert.equal(command(all, ev(key, code, "altgr"), "git"), null, key);
});

test("macOS: Cmd statt Strg, Option tippt Sonderzeichen", () => {
  const mac = buildKeymap([], [], true);
  assert.equal(command(mac, ev("s", "KeyS", "meta"), "editor"), "editor.save");
  assert.equal(command(mac, ev("s", "KeyS", "ctrl"), "editor"), null);
  assert.equal(command(mac, ev("Ω", "KeyZ", "alt"), "code"), "editor.wrap");
  assert.equal(command(mac, ev("ArrowLeft", "ArrowLeft", "meta", "alt"), "code"), "editor.back");
  assert.equal(command(std, ev("ArrowLeft", "ArrowLeft", "alt"), "code"), "editor.back");
  assert.equal(keyLabel(mac, "git.push"), "⌘+⇧+P");
  assert.equal(keyLabel(std, "git.push"), "Strg+Umschalt+P");
  assert.equal(keyLabel(std, "help.toggle"), "Strg+/");
});

test("Standardbelegung ohne Konflikte", () => {
  assert.deepEqual(conflicts(std), []);
  assert.deepEqual(conflicts(buildKeymap([], [], true)), []);
});

test("Entfernen mit und ohne Taste", () => {
  const one = user([{ key: "Mod+Shift+W", command: "-view.back" }]);
  assert.equal(command(one, ev("W", "KeyW", "ctrl", "shift"), "app"), null);
  assert.equal(keyLabel(one, "view.back"), "Umschalt+Esc");
  const none = user([{ command: "-view.back" }, { key: "F5", command: "-git.refresh" }]);
  assert.equal(keyLabel(none, "view.back"), "");
  assert.equal(keyLabel(none, "git.refresh"), "");
});

test("User vor App vor Plugin, je Taste und Kontext", () => {
  const plugins = [{ command: "plugin:jira/open", key: "Mod+S" }, { command: "plugin:jira/new", key: "Mod+J" }];
  assert.equal(command(buildKeymap([], plugins, false), ev("s", "KeyS", "ctrl"), "editor"), "editor.save");
  const map = user([{ key: "Mod+S", command: "editor.quickOpen" }, { key: "Alt+J", command: "plugin:jira/open" }], false, plugins);
  assert.equal(command(map, ev("s", "KeyS", "ctrl"), "editor"), "editor.quickOpen");
  // nur im Kontext "editor" weggenommen
  assert.equal(command(map, ev("s", "KeyS", "ctrl"), "code"), "editor.save");
  assert.equal(command(map, ev("j", "KeyJ", "alt"), "editor"), "plugin:jira/open");
  assert.equal(command(map, ev("j", "KeyJ", "ctrl"), "editor"), "plugin:jira/new");
  const clash = user([{ key: "Mod+1", command: "git.push" }]);
  assert.deepEqual(conflicts(clash), [{ key: "Ctrl+1", commands: ["git.push", "view.claude"] }]);
});

test("Kaputte Datei und Eintraege", () => {
  assert.equal(parseKeys("[{", false).errors.length, 1);
  assert.equal(parseKeys("{}", false).errors.length, 1);
  assert.deepEqual(parseKeys("\uFEFF  ", false), { rules: [], errors: [] });
  const bad = [
    null,
    { key: "Mod+J" },
    { key: "Mod+J", command: "nope" },
    { command: "git.push" },
    { key: "Hyper+J", command: "git.push" },
    { key: "Mod+Nope", command: "-git.push" },
    { key: "Mod+C", command: "git.push" },
    { key: "Mod+R", command: "git.push" },
    { key: "Ctrl+Tab", command: "git.push" },
    { key: "Mod+Shift+F12", command: "git.push" },
    { key: "Mod+-", command: "git.push" },
    { key: "Ctrl+Alt+Q", command: "git.push" },
    { key: "J", command: "git.push" },
  ];
  const got = parseKeys(JSON.stringify([...bad, { key: "Alt+J", command: "git.push", when: "x" }]), false);
  assert.equal(got.errors.length, bad.length);
  assert.match(got.errors[0], /Eintrag 1/);
  assert.deepEqual(got.rules, [{ command: "git.push", key: "Alt+J" }]);
  // Option tippt auf dem Mac Zeichen
  assert.equal(parseKeys('[{"key":"Alt+J","command":"git.push"}]', true).errors.length, 1);
  assert.equal(parseKeys('[{"key":"Mod+Alt+J","command":"git.push"}]', true).errors.length, 0);
});

test("mehrere Kontexte: eine lokale User-Regel nimmt dem globalen Standard die Taste", () => {
  const map = buildKeymap([{ command: "git.push", key: "Ctrl+1" }], [], false);
  assert.equal(command(map, ev("1", "Digit1", "ctrl"), ["global", "git"]), "git.push");
  assert.equal(command(map, ev("1", "Digit1", "ctrl"), ["global", "editor"]), "view.claude");
});

test("Anzeige: alle Tasten, Trenner, Bereiche und Paare", () => {
  assert.deepEqual(keyLabels(std, "view.back", " + "), ["Strg + Umschalt + W", "Umschalt + Esc"]);
  assert.equal(keyLabel(buildKeymap([], [], true), "start.open1", ""), "⌥1");
  const views = ["view.claude", "view.editor", "view.git"];
  const nine = Array.from({ length: 9 }, (_, i) => `start.open${i + 1}`);
  assert.equal(keyRange(std, views, false, " + "), "Strg + 1 / 2 / 3");
  assert.equal(keyRange(std, nine, true), "Alt+1 … 9");
  const own = buildKeymap([{ command: "view.editor", key: "Ctrl+J" }], [], false);
  assert.equal(keyRange(own, views, false), "Strg+1\nStrg+J\nStrg+3");
  const none = buildKeymap(views.map((command) => ({ command, remove: true })), [], false);
  assert.equal(keyRange(none, views, false), "");
  assert.equal(keyRange(buildKeymap([{ command: "view.claude", remove: true }], [], false), views, false), "—\nStrg+2\nStrg+3");
  assert.equal(keyPair("F7", ""), "F7 / —");
  assert.equal(keyPair("", ""), "");
});

test("Tab Tastatur: Namen, verdeckte Plugin-Tasten, Mod+S nur im Editor, feste Code-Tasten", () => {
  for (const c of COMMANDS) assert.notEqual(commandName(c.id), c.id, c.id);
  const plugins = [{ command: "plugin:a/x", key: "Mod+P" }, { command: "plugin:a/y", key: "alt+j" }];
  const rules = parseKeys(JSON.stringify([{ key: "Alt+J", command: "git.push" }, { key: "Mod+S", command: "editor.quickOpen" }]), false).rules;
  const map = buildKeymap(rules, plugins, false);
  assert.deepEqual(
    shadowed(map, rules, plugins).filter((h) => h.command.startsWith("plugin:")),
    [{ command: "plugin:a/x", key: "Ctrl+P", by: "editor.quickOpen" }],
    "git-Regel verdeckt im Editor nichts",
  );
  assert.equal(command(map, ev("s", "KeyS", "ctrl"), "merge"), "merge.save");
  assert.equal(command(map, ev("s", "KeyS", "ctrl"), ["code", "editor"]), "editor.quickOpen");
  const git = parseKeys(JSON.stringify([{ key: "Mod+S", command: "git.push" }]), false).rules;
  assert.equal(command(buildKeymap(git, [], false), ev("s", "KeyS", "ctrl"), ["code", "editor"]), "editor.save");
  assert.ok(fixedInCode("Ctrl+D", false) && fixedInCode("Meta+D", true) && !fixedInCode("Ctrl+D", true));
});

test("Ungueltiges JSON nennt Zeile und Spalte", () => {
  const at = (text: string) => parseKeys(text, false).errors[0].match(/\d+/g)?.join(":");
  assert.equal(at("{kaputt"), "1:2");
  assert.equal(at("\n[\n  { \"key\": \"Alt+J\" },\n]"), "4:1");
  assert.equal(at("[1] x"), "1:5");
  assert.equal(at("[\r\n  'a']"), "2:3");
  assert.equal(at("["), "1:2");
});
