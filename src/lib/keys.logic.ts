// Tastenbelegung: Befehlstabelle, keybindings.json, Rangfolge User > App > Plugin, Abgleich und Anzeige. Rein, ohne Laufzeit.
import { t } from "./i18n.ts";
import { checkKey, matchKey } from "./plugins/keyspec.ts";

export type Context = "global" | "app" | "list" | "editor" | "code" | "git" | "merge";
export type Command = { id: string; contexts: readonly Context[]; keys: readonly string[]; mac?: readonly string[] };
/** Eintrag der keybindings.json; `key` ist schon kanonisch und fehlt nur beim Entfernen aller Belegungen. */
export type Rule = { command: string; key?: string; remove?: boolean };
export type Binding = { command: string; key: string; source: "user" | "app" | "plugin"; contexts: readonly Context[] };
export type Keymap = { mac: boolean; bindings: Binding[] };

const cmd = (id: string, context: Context | Context[], keys: string | string[], mac?: string[]): Command => ({
  id,
  contexts: [context].flat(),
  keys: [keys].flat(),
  mac,
});
const nine = Array.from({ length: 9 }, (_, i) => cmd(`start.open${i + 1}`, "list", `Alt+${i + 1}`));

/** Umbelegbare Befehle; die erste Taste ist die angezeigte. Feste Tasten (F1, Esc, Zoom, Terminal ...) stehen nicht hier. */
export const COMMANDS: readonly Command[] = [
  cmd("view.claude", "global", "Mod+1"),
  cmd("view.editor", "global", "Mod+2"),
  cmd("view.git", "global", "Mod+3"),
  cmd("project.reveal", "global", "Mod+Shift+E"),
  cmd("session.new", "global", "Mod+Shift+T"),
  cmd("help.toggle", "app", "Mod+Slash"),
  cmd("view.back", "app", ["Mod+Shift+W", "Shift+Escape"]),
  ...nine,
  cmd("start.search", "list", "Mod+K"),
  cmd("start.rescan", "list", "Mod+R"),
  cmd("start.root", "list", "Mod+O"),
  cmd("start.pin", "list", "Mod+D"),
  cmd("start.clone", "list", "Mod+N"),
  cmd("start.create", "list", "Mod+Shift+N"),
  cmd("start.free", "list", "Mod+T"),
  cmd("start.new", "list", "Mod+Shift+Enter"),
  cmd("editor.save", ["editor", "code"], "Mod+S"),
  cmd("editor.closeTab", "editor", "Mod+W"),
  cmd("editor.quickOpen", "editor", "Mod+P"),
  cmd("editor.projectSymbols", "editor", "Mod+T"),
  cmd("editor.search", "editor", "Mod+Shift+F"),
  cmd("editor.fileSymbols", "editor", "Mod+Shift+O"),
  cmd("editor.commands", "editor", "Mod+Shift+P"),
  cmd("editor.problems", ["editor", "code"], "Mod+Shift+M"),
  cmd("editor.gotoLine", "editor", "Ctrl+G"),
  cmd("editor.wrap", "code", "Alt+Z"),
  cmd("editor.mention", "code", "Mod+Alt+K"),
  // Ctrl+- ist ausserhalb macOS Zoom und kommt nie bis CodeMirror.
  cmd("editor.back", "code", "Alt+ArrowLeft", ["Ctrl+Minus", "Mod+Alt+ArrowLeft"]),
  cmd("editor.forward", "code", ["Alt+ArrowRight", "Ctrl+Shift+Minus"], ["Ctrl+Shift+Minus", "Mod+Alt+ArrowRight"]),
  cmd("editor.selectMore", "code", "Shift+Alt+ArrowRight", ["Ctrl+Shift+Mod+ArrowRight"]),
  cmd("editor.selectLess", "code", "Shift+Alt+ArrowLeft", ["Ctrl+Shift+Mod+ArrowLeft"]),
  cmd("git.changes", "git", "Alt+1"),
  cmd("git.history", "git", "Alt+2"),
  cmd("git.releases", "git", "Alt+3"),
  cmd("git.ci", "git", "Alt+4"),
  cmd("git.unity", "git", "Alt+5"),
  cmd("git.fetch", "git", "Mod+Shift+F"),
  cmd("git.push", "git", "Mod+Shift+P"),
  cmd("git.pull", "git", "Mod+Shift+L"),
  cmd("git.jump", "git", "Mod+G"),
  cmd("git.refresh", "git", "F5"),
  cmd("git.commit", "git", "Mod+Enter"),
  cmd("git.commitPush", "git", "Mod+Shift+Enter"),
  cmd("merge.next", "merge", "F7"),
  cmd("merge.prev", "merge", "Shift+F7"),
  cmd("merge.save", "merge", "Mod+S"),
];
const BY_ID = new Map(COMMANDS.map((c) => [c.id, c]));

/** Lesbarer Name eines App-Befehls; unbekannte bleiben ihre ID. */
export function commandName(id: string): string {
  const n = /^start\.open(\d)$/.exec(id)?.[1];
  if (n) return t("Treffer {n} öffnen", { n });
  const names: Record<string, string> = {
    "view.claude": t("Claude-Ansicht"),
    "view.editor": t("Editor-Ansicht"),
    "view.git": t("Git-Ansicht"),
    "project.reveal": t("Projektordner im Dateimanager öffnen"),
    "help.toggle": t("Tastenkürzel-Übersicht"),
    "session.new": t("Neue Claude-Sitzung"),
    "view.back": t("Zurück zu den Projekten"),
    "start.search": t("Suche fokussieren"),
    "start.rescan": t("Neu einlesen"),
    "start.root": t("Dev-Ordner wechseln"),
    "start.pin": t("Projekt anpinnen"),
    "start.clone": t("Repo klonen"),
    "start.create": t("Neues Repo anlegen"),
    "start.free": t("Claude ohne Projekt"),
    "start.new": t("Neue Sitzung im gewählten Projekt"),
    "editor.save": t("Datei speichern"),
    "editor.closeTab": t("Datei-Tab schließen"),
    "editor.quickOpen": t("Datei suchen und öffnen"),
    "editor.projectSymbols": t("Symbol im Projekt suchen"),
    "editor.search": t("In Dateien suchen"),
    "editor.fileSymbols": t("Symbol in der Datei suchen"),
    "editor.commands": t("Befehlspalette"),
    "editor.problems": t("Probleme ein- und ausblenden"),
    "editor.gotoLine": t("Zu Zeile springen"),
    "editor.wrap": t("Zeilenumbruch umschalten"),
    "editor.mention": t("Auswahl an Claude erwähnen"),
    "editor.back": t("Zur vorigen Cursorposition"),
    "editor.forward": t("Zur nächsten Cursorposition"),
    "editor.selectMore": t("Auswahl vergrößern"),
    "editor.selectLess": t("Auswahl verkleinern"),
    "git.changes": t("Git: Änderungen"),
    "git.history": t("Git: Verlauf"),
    "git.releases": t("Git: Releases"),
    "git.ci": t("Git: CI"),
    "git.unity": t("Git: Unity"),
    "git.fetch": "Git: Fetch",
    "git.push": "Git: Push",
    "git.pull": "Git: Pull",
    "git.jump": t("Git: zur Referenz springen"),
    "git.refresh": t("Git: Aktualisieren"),
    "git.commit": "Git: Commit",
    "git.commitPush": t("Git: Commit und Push"),
    "merge.next": t("Merge-Editor: nächster Konflikt"),
    "merge.prev": t("Merge-Editor: vorheriger Konflikt"),
    "merge.save": t("Merge-Editor: speichern"),
  };
  return names[id] ?? id;
}

/** Zeichen je Scan-Code-Name, das erste ist das Grundzeichen; "_" ist Umschalt+Minus (US und QWERTZ). */
const CHARS: Record<string, string> = {
  Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Semicolon: ";", Quote: "'",
  BracketLeft: "[", BracketRight: "]", Minus: "-_", Equal: "=", Backquote: "`",
};

/** "Mod+Shift+p" -> "Ctrl+Shift+P" (Mac: "Meta+Shift+P"); auch "Mod+/" geht. null bei unbekannter oder doppelter Zusatztaste. */
function canon(spec: string, mac: boolean): string | null {
  const parts = spec.split("+").map((s) => s.trim());
  let key = parts.pop() ?? "";
  const mods = parts.map((p) => p.toLowerCase()).map((m) => (m === "mod" ? (mac ? "meta" : "ctrl") : m));
  const order = ["Ctrl", "Meta", "Alt", "Shift"].filter((m) => mods.includes(m.toLowerCase()));
  if (order.length !== mods.length) return null;
  key = Object.keys(CHARS).find((n) => CHARS[n][0] === key) ?? (key.length === 1 ? key.toUpperCase() : key);
  return [...order, key].join("+");
}

/** Fehlertext zu einer User-Belegung oder null; `key` ist kanonisch, `spec` wie geschrieben. */
function refuse(spec: string, key: string, mac: boolean): string | null {
  const mods = key.split("+");
  const name = mods.pop()!;
  const has = (m: string) => mods.includes(m);
  const primary = has(mac ? "Meta" : "Ctrl");
  const reserved =
    name === "F1" || name === "F5" || name === "Escape" ||
    (name === "Tab" && has("Ctrl")) ||
    (name === "R" && (has("Ctrl") || has("Meta"))) ||
    // Theme-CSS aus/an (+page.svelte)
    (name === "F12" && primary && has("Shift") && !has("Alt")) ||
    // Zoom (zoom.ts): Strg/Cmd mit + = - 0, ohne Alt
    (primary && !has("Alt") && (name === "Equal" || (!has("Shift") && (name === "Minus" || name === "0"))));
  if (reserved) return t("Kürzel „{spec}“ ist reserviert", { spec });
  // Alt ohne Strg ausserhalb macOS darf der User (Alt+1 ist Standard), Plugins nicht.
  return checkKey(key, !mac && !has("Ctrl"))?.replace(key, spec) ?? null;
}

const JSON_TOKEN = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/** Stelle, an der ungueltiges JSON abbricht; die Engine nennt sie nicht bei jedem Fehler. */
function jsonErrorAt(s: string): number {
  let i = 0;
  const next = () => {
    while (" \t\r\n".includes(s[i] ?? "-")) i++;
    return s[i];
  };
  const token = () => {
    JSON_TOKEN.lastIndex = i;
    if (!JSON_TOKEN.test(s)) return false;
    i = JSON_TOKEN.lastIndex;
    return true;
  };
  const value = (): boolean => {
    const open = next();
    if (open !== "[" && open !== "{") return token();
    const close = open === "[" ? "]" : "}";
    i++;
    if (next() === close) return ++i > 0;
    for (;;) {
      if (open === "{") {
        if (next() !== '"' || !token() || next() !== ":") return false;
        i++;
      }
      if (!value()) return false;
      if (next() === close) return ++i > 0;
      if (s[i] !== ",") return false;
      i++;
    }
  };
  if (value()) next();
  return i;
}

/** Inhalt der keybindings.json; fehlerhafte Eintraege fallen einzeln weg. */
export function parseKeys(text: string, mac: boolean): { rules: Rule[]; errors: string[] } {
  const rules: Rule[] = [];
  const errors: string[] = [];
  // Windows-Editoren schreiben gern ein BOM.
  const src = text.replace(/^\uFEFF/, "").trim();
  if (!src) return { rules, errors };
  let data: unknown;
  try {
    data = JSON.parse(src);
  } catch {
    // Eigene Worte statt des englischen Engine-Texts; Zeile und Spalte beziehen sich auf die ungekuerzte Datei.
    const file = text.replace(/^\uFEFF/, "");
    const before = file.slice(0, jsonErrorAt(file)).split("\n");
    return { rules, errors: [t("keybindings.json ist kein gültiges JSON (Zeile {line}, Spalte {column})", { line: before.length, column: before.at(-1)!.length + 1 })] };
  }
  if (!Array.isArray(data)) return { rules, errors: [t("keybindings.json muss eine Liste sein")] };
  data.forEach((x: unknown, i) => {
    const fail = (error: string) => void errors.push(t("keybindings.json, Eintrag {n}: {error}", { n: i + 1, error }));
    const { command: id, key: spec } = (x ?? {}) as { command?: unknown; key?: unknown };
    if (typeof id !== "string" || !id) return fail(t("command fehlt"));
    const remove = id.startsWith("-");
    const command = remove ? id.slice(1) : id;
    if (!BY_ID.has(command) && !/^plugin:[^/]+\/.+$/.test(command)) return fail(t("unbekannter Befehl „{command}“", { command }));
    if (spec === undefined && remove) return void rules.push({ command, remove });
    if (typeof spec !== "string" || !spec) return fail(t("key fehlt"));
    const key = canon(spec, mac);
    if (key === null) return fail(checkKey(spec) ?? spec);
    // Entfernen darf auch reservierte Tasten nennen (F5, Mod+R sind Standard), aber keine erfundenen.
    const unknown = t("Kürzel „{spec}“: unbekannte Taste „{key}“", { spec: key, key: key.split("+").pop()! });
    const wrong = remove ? (checkKey(key) === unknown ? unknown : null) : refuse(spec, key, mac);
    if (wrong) return fail(wrong);
    rules.push(remove ? { command, key, remove } : { command, key });
  });
  return { rules, errors };
}

/** Kanonische Taste zur Anzeige, z. B. "Strg+Umschalt+F". */
export function keyName(key: string, mac: boolean, sep = "+"): string {
  const names: Record<string, string> = {
    Ctrl: mac ? "⌃" : t("Strg"),
    Meta: mac ? "⌘" : "Meta",
    Alt: mac ? "⌥" : "Alt",
    Shift: mac ? "⇧" : t("Umschalt"),
    Escape: "Esc",
    ArrowLeft: "←",
    ArrowRight: "→",
    ArrowUp: "↑",
    ArrowDown: "↓",
  };
  return key.split("+").map((p) => names[p] ?? CHARS[p]?.[0] ?? p).join(sep);
}

/**
 * Wirksame Belegung, User zuerst. `plugins`: contributes.keybindings mit command "plugin:<id>/<befehl>".
 * Eine hoehere Quelle nimmt der niedrigeren die Taste nur in den gemeinsamen Kontexten weg.
 */
export function buildKeymap(rules: readonly Rule[], plugins: readonly { command: string; key: string }[], mac: boolean): Keymap {
  let user: Binding[] = [];
  let app: Binding[] = COMMANDS.flatMap((c) =>
    ((mac && c.mac) || c.keys).map((k): Binding => ({ command: c.id, key: canon(k, mac)!, source: "app", contexts: c.contexts })),
  );
  let plugin = plugins.flatMap((p): Binding[] => {
    const key = canon(p.key, mac);
    return key ? [{ command: p.command, key, source: "plugin", contexts: ["editor"] }] : [];
  });
  for (const r of rules) {
    if (r.remove) {
      const keep = (b: Binding) => b.command !== r.command || (!!r.key && b.key !== r.key);
      [user, app, plugin] = [user.filter(keep), app.filter(keep), plugin.filter(keep)];
    } else if (r.key) {
      // Spaeterer Eintrag gewinnt, darum vorn einreihen.
      user.unshift({ command: r.command, key: r.key, source: "user", contexts: BY_ID.get(r.command)?.contexts ?? ["editor"] });
    }
  }
  const bindings: Binding[] = [];
  for (const b of [...user, ...app, ...plugin]) {
    const contexts = b.contexts.filter((c) => !bindings.some((h) => h.source !== b.source && h.key === b.key && h.contexts.includes(c)));
    if (contexts.length) bindings.push({ ...b, contexts });
  }
  return { mac, bindings };
}

export type KeyEvent = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "getModifierState">;

/** Buchstaben und Satzzeichen nach e.key (Layout: Strg+/ ist auf QWERTZ Umschalt+7, Y/Z getauscht), Rest nach e.code. */
function hits(spec: string, e: KeyEvent, mac: boolean): boolean {
  const name = spec.slice(spec.lastIndexOf("+") + 1);
  let { code, shiftKey } = e;
  const chars = CHARS[name];
  if (chars) {
    code = e.key.length === 1 && chars.includes(e.key) ? name : "";
    // Ohne Shift in der Belegung darf Umschalt das Grundzeichen erzeugen.
    if (!spec.includes("Shift+") && e.key === chars[0]) shiftKey = false;
  } else if (/^[A-Z]$/.test(name)) {
    // Ohne ASCII-Zeichen (Option auf dem Mac, kyrillisches Layout) bleibt nur die Tastenposition.
    if (/^[ -~]$/.test(e.key)) code = `Key${e.key.toUpperCase()}`;
  } else if (code === "NumpadEnter") code = "Enter";
  return matchKey(spec, { code, shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey }, mac);
}

/** Befehl zum Tastendruck in diesem Kontext oder null. AltGr tippt Zeichen und zaehlt nie. */
export function command(map: Keymap, e: KeyEvent, context: Context | readonly Context[]): string | null {
  if (e.getModifierState("AltGraph")) return null;
  const active = [context].flat();
  return map.bindings.find((b) => b.contexts.some((c) => active.includes(c)) && hits(b.key, e, map.mac))?.command ?? null;
}

/** Anzeige aller wirksamen Tasten eines Befehls, z. B. ["Strg+Umschalt+F"]; `sep` steht zwischen den Teilen. */
export function keyLabels(map: Keymap, id: string, sep = "+"): string[] {
  return map.bindings.filter((b) => b.command === id).map((b) => keyName(b.key, map.mac, sep));
}

/** Die erste Taste; "" ohne Belegung. */
export const keyLabel = (map: Keymap, id: string, sep = "+"): string => keyLabels(map, id, sep)[0] ?? "";

/** Zwei Tasten zu zwei Begriffen ("A / B"); "—" haelt den Platz der fehlenden. */
export const keyPair = (a: string, b: string): string => (a || b ? `${a || "—"} / ${b || "—"}` : "");

/**
 * Mehrere Befehle in fester Reihenfolge: "Alt+1 … 5" bzw. "Strg+1 / 2 / 3", solange sie auf 1, 2, 3 ... liegen.
 * Sonst eine Zeile je Befehl ("—" ohne Belegung), damit die Zuordnung zur Beschreibung bleibt; "" ganz ohne Belegung.
 */
export function keyRange(map: Keymap, ids: readonly string[], dots: boolean, sep = "+"): string {
  const labels = ids.map((id) => keyLabel(map, id, sep));
  const stem = labels[0].slice(0, -1);
  if (labels.every((l, i) => l === stem + (i + 1)))
    return dots ? `${labels[0]} … ${ids.length}` : [labels[0], ...ids.slice(1).map((_, i) => i + 2)].join(" / ");
  return labels.some(Boolean) ? labels.map((l) => l || "—").join("\n") : "";
}

const meets = (a: readonly Context[], b: readonly Context[]) => a.includes("global") || b.includes("global") || a.some((c) => b.includes(c));

/** Standardbelegungen (App, Plugin), deren Taste eine hoehere Quelle mit anderem Befehl belegt; vom User entfernte zaehlen nicht. */
export function shadowed(map: Keymap, rules: readonly Rule[], plugins: readonly { command: string; key: string }[]): { command: string; key: string; by: string }[] {
  const defaults = [
    ...buildKeymap([], [], map.mac).bindings,
    ...plugins.map((p): Binding => ({ command: p.command, key: canon(p.key, map.mac) ?? "", source: "plugin", contexts: ["editor"] })),
  ];
  return defaults.flatMap((d) => {
    if (rules.some((r) => r.remove && r.command === d.command && (!r.key || r.key === d.key))) return [];
    // Plugin-Kuerzel feuern nur im Editor: dort gehen ihnen auch App- und CodeMirror-Befehle vor.
    const at: readonly Context[] = d.source === "plugin" ? ["editor", "code", "app"] : d.contexts;
    const win = map.bindings.find(
      (b) => b.key === d.key && b.command !== d.command && (b.source === "user" || (b.source === "app" && d.source === "plugin")) && meets(b.contexts, at),
    );
    return win ? [{ command: d.command, key: d.key, by: win.command }] : [];
  });
}

// Feste Tasten von CodeMirror (basicSetup, Suche) und der Erweiterung "lsp".
// shortcut: von Hand gepflegte Auswahl, nur fuer den Hinweis im Tab; keine Abfrage der laufenden Keymaps.
const FIXED = [
  "Mod+F", "Mod+D", "Mod+G", "F3", "Mod+U", "Mod+I", "Mod+Enter", "Mod+Slash", "Alt+A", "Alt+L", "Mod+BracketLeft", "Mod+BracketRight",
  "Mod+Shift+K", "Mod+Shift+L", "Mod+Shift+Backslash", "Mod+Alt+Backslash", "Mod+Alt+G", "Alt+ArrowUp", "Alt+ArrowDown", "Shift+Alt+ArrowUp",
  "Shift+Alt+ArrowDown", "Mod+Alt+ArrowUp", "Mod+Alt+ArrowDown", "Mod+Space", "Ctrl+Space", "F8", "Alt+Enter", "Mod+Period", "F2", "F12",
  "Mod+F12", "Shift+F12", "Alt+F12", "Alt+Space", "Shift+Alt+F",
];
/** Kanonische Taste, die im Code-Editor schon fest belegt ist. */
export const fixedInCode = (key: string, mac: boolean): boolean => FIXED.some((f) => canon(f, mac) === key);

/** Wirksame Tasten mit mehreren Befehlen, deren Kontexte sich treffen ("global" trifft alle). */
export function conflicts(map: Keymap): { key: string; commands: string[] }[] {
  const found = new Map<string, Set<string>>();
  map.bindings.forEach((a, i) => {
    for (const b of map.bindings.slice(i + 1)) {
      if (a.key !== b.key || a.command === b.command || !meets(a.contexts, b.contexts)) continue;
      found.set(a.key, (found.get(a.key) ?? new Set()).add(a.command).add(b.command));
    }
  });
  return [...found].map(([key, set]) => ({ key, commands: [...set] }));
}
