// Manifest der Plugin-API v2 (Vertrag: atelier-editor.d.ts). Reine Funktionen ohne Laufzeit-Importe.
// manifestVersion 1 geht unveraendert an parseManifest (extensions.logic.ts); bei 2 prueft diese Datei die neuen Felder und
// laesst settings/linkProviders von parseManifest pruefen, damit es nur eine Regel dafuer gibt.
import { t } from "../i18n.ts";
import { COMMANDS } from "../keys.logic.ts";
import { checkKey } from "./keyspec.ts";
import { parseManifest, type CommandDecl, type KeybindingDecl, type LanguageDecl, type LanguageServerDecl, type Manifest, type McpToolDecl, type PanelDecl, type Parsed, type ViewerDecl } from "../extensions.logic.ts";

/** Version der Plugin-API, gegen die `engines.atelier` geprueft wird. */
export const API_VERSION = "2.0.0";

/** Bekannte Felder je Ort; ein Test haelt sie gegen manifest.schema.json. */
export const FIELDS = {
  contributes: ["settings", "linkProviders", "commands", "keybindings", "panels", "languages", "viewers", "mcpTools", "languageServers"],
  commands: ["id", "title", "icon"],
  panels: ["id", "title", "icon", "area"],
  keybindings: ["command", "key"],
  languages: ["id", "title", "extensions", "filenames", "grammar", "configuration"],
  grammar: ["path", "scopeName", "embedded"],
  viewers: ["id", "title", "extensions"],
  mcpTools: ["name", "description", "inputSchema", "readOnly"],
  languageServers: ["id", "title", "languages", "command", "args", "initializationOptions", "settings", "hint"],
};
const IDENT = /^[a-z][a-z0-9-]*$/;
const AREAS = ["left", "right", "bottom", "editor"];
/** Relativer Pfad ohne "..", Backslash und Laufwerk. */
const REL = /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[^\\:\0]+$/;
const SCOPE = /^[A-Za-z0-9_+-]+(\.[A-Za-z0-9_+-]+)*$/;
/** Wie hidden() in plugin_proc.rs: Zeichen, die in der Freigabefrage einen anderen Text vortaeuschten. */
const HIDDEN = /[\p{Cc}\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u034F\u17B4\u17B5\uFFF9-\uFFFB]/u;
/** Sprach- und Server-IDs von languageServers. */
const SERVER_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** Nur ein Name: kein Pfad, kein Laufwerk, keine Leerzeichen. */
const COMMAND = /^[A-Za-z0-9_][A-Za-z0-9._+-]{0,63}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Semver-Bereich gegen API_VERSION: Vergleiche (^, ~, >=, <=, >, <, ohne = genau) durch Leerzeichen verbunden (alle muessen passen), oder *.
 * Wie bei npm heisst "2" 2.x und "2.1" 2.1.x. null = nicht verstanden.
 */
export function satisfies(range: string, api = API_VERSION): boolean | null {
  const r = range.trim();
  if (r === "*") return true;
  const have = api.split(".").map(Number);
  let all = r !== "";
  for (const part of r.split(/\s+/)) {
    const m = /^(\^|~|>=|<=|>|<)?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(part);
    if (!m) return null;
    const given = m.slice(2).filter((x) => x !== undefined).length;
    const want = [+m[2], +(m[3] ?? 0), +(m[4] ?? 0)];
    const at = want.findIndex((w, i) => w !== have[i]);
    const c = at < 0 ? 0 : have[at] > want[at] ? 1 : -1;
    const ok =
      m[1] === ">=" ? c >= 0
      : m[1] === ">" ? c > 0
      : m[1] === "<=" ? c <= 0
      : m[1] === "<" ? c < 0
      : m[1] === "^" ? have[0] === want[0] && c >= 0
      : m[1] === "~" ? have[0] === want[0] && (given < 2 || have[1] === want[1]) && c >= 0
      : have.slice(0, given).every((x, i) => x === want[i]);
    all &&= ok;
  }
  return all;
}

/** Vom Editor selbst belegt (Handler laufen vor denen der Erweiterungen): ein gleiches Kuerzel einer Erweiterung wird nie ausgeloest. */
const CORE_KEYS = COMMANDS.filter((c) => c.contexts.some((x) => x !== "list" && x !== "git" && x !== "merge")).flatMap((c) => c.keys);

/** Gleiche Kuerzel gleich schreiben (Ctrl wie Mod, Reihenfolge und Gross-/Kleinschreibung egal). */
const canonKey = (spec: string) => {
  const parts = spec.split("+").map((s) => s.trim());
  const key = parts.pop() ?? "";
  return [...new Set(parts.map((p) => (p.toLowerCase() === "ctrl" ? "mod" : p.toLowerCase())))].sort().concat(key.toUpperCase()).join("+");
};

class Invalid extends Error {}
const bad = (msg: string): never => {
  throw new Invalid(msg);
};
const text = (o: Record<string, unknown>, k: string, path: string, max: number, optional = false) => {
  const v = o[k];
  if (v === undefined && optional) return undefined;
  if (typeof v !== "string" || !v) bad(t("{path}{k} muss ein Text sein", { path, k }));
  if ((v as string).length > max) bad(t("{path}{k} ist länger als {max} Zeichen", { path, k, max }));
  return v as string;
};
const items = (c: Record<string, unknown>, k: string): Record<string, unknown>[] => {
  const v = c[k] ?? [];
  if (!Array.isArray(v) || !v.every(isObj)) bad(t("contributes.{k} muss eine Liste von Objekten sein", { k }));
  return v as Record<string, unknown>[];
};
const local = (o: Record<string, unknown>, path: string) => {
  const id = text(o, "id", path, 32)!;
  if (!IDENT.test(id)) bad(t("{path}id darf nur a–z, 0–9 und - enthalten und muss mit einem Buchstaben beginnen", { path }));
  return id;
};
const dup = (ids: string[], path: string) => {
  const d = ids.find((x, i) => ids.indexOf(x) !== i);
  if (d !== undefined) bad(t("{path}: id „{value}“ kommt doppelt vor", { path, value: d }));
};

const clean = (v: unknown): boolean =>
  typeof v === "string" ? !HIDDEN.test(v) : typeof v !== "object" || v === null || Object.entries(v).every(([k, x]) => !HIDDEN.test(k) && clean(x));

/** contributes.languageServers, dieselben Grenzen wie plugins::servers in Rust: sonst zeigte die Freigabefrage nicht alles. */
function languageServers(co: Record<string, unknown>, extra: (o: Record<string, unknown>, known: string[], path: string) => void): LanguageServerDecl[] {
  const list = items(co, "languageServers");
  const wrong = (field: string) => bad(t("contributes.languageServers: {field} ist ungültig", { field }));
  if (list.length > 8) wrong("list");
  const plain = (v: unknown, max: number): v is string => typeof v === "string" && !!v && v.length <= max && !HIDDEN.test(v);
  const out = list.map((o, i): LanguageServerDecl => {
    extra(o, FIELDS.languageServers, `contributes.languageServers[${i}].`);
    const { id, title, languages, command, hint } = o;
    const args = (o.args ?? []) as unknown[];
    if (typeof id !== "string" || !SERVER_ID.test(id)) wrong("id");
    if (!plain(title, 40)) wrong("title");
    if (!Array.isArray(languages) || !languages.length || languages.length > 20 || !languages.every((l) => typeof l === "string" && SERVER_ID.test(l))) wrong("languages");
    if (typeof command !== "string" || !COMMAND.test(command)) wrong("command");
    // Ohne Anfuehrungszeichen ist die angezeigte Befehlszeile eindeutig.
    if (!Array.isArray(args) || args.length > 16 || !args.every((a) => plain(a, 200) && !a.includes('"'))) wrong("args");
    if ((command as string).length + (args as string[]).reduce((n, a) => n + a.length, 0) > 1000) wrong("args");
    for (const key of ["initializationOptions", "settings"])
      if (o[key] != null && (!isObj(o[key]) || JSON.stringify(o[key]).length > 2000 || !clean(o[key]))) wrong(key);
    if (hint != null && !plain(hint, 300)) wrong("hint");
    return {
      id: id as string,
      title: title as string,
      languages: languages as string[],
      command: command as string,
      args: args as string[],
      initializationOptions: (o.initializationOptions ?? undefined) as Record<string, unknown> | undefined,
      settings: (o.settings ?? undefined) as Record<string, unknown> | undefined,
      hint: (hint ?? undefined) as string | undefined,
    };
  });
  dup(out.map((s) => s.id), "contributes.languageServers");
  return out;
}

/** Wie parseManifest, aber auch für manifestVersion 2. */
export function parsePluginManifest(src: string): Parsed {
  let raw: unknown;
  try {
    raw = JSON.parse(src);
  } catch {
    return parseManifest(src);
  }
  if (!isObj(raw) || raw.manifestVersion !== 2) return parseManifest(src);
  try {
    const c = raw.contributes ?? {};
    if (!isObj(c)) bad(t("contributes muss ein Objekt sein"));
    const co = c as Record<string, unknown>;
    // v1-Teile (Felder, Einstellungen, Links) durch den v1-Parser; v2-Felder vorher abtrennen.
    const { main, activationEvents, permissions, engines, ...v1 } = raw;
    const base = parseManifest(
      JSON.stringify({ ...v1, manifestVersion: 1, contributes: { settings: co.settings, linkProviders: co.linkProviders } }),
    );
    if ("error" in base) return base;
    const m = base.manifest;
    const warnings = base.warnings;
    if (m.id.length > 16) bad(t("id ist länger als {max} Zeichen", { max: 16 }));
    if (m.name.length > 32) bad(t("name ist länger als {max} Zeichen", { max: 32 }));

    if (!isObj(engines) || typeof engines.atelier !== "string") bad(t("engines.atelier fehlt (z. B. ^2.0.0)"));
    const ok = satisfies((engines as { atelier: string }).atelier);
    if (ok === null) bad(t("engines.atelier „{range}“ ist kein Versionsbereich wie ^2.0.0", { range: (engines as { atelier: string }).atelier }));
    if (!ok) return { error: t("Benötigt eine andere Version von L'Atelier (API {range})", { range: (engines as { atelier: string }).atelier }) };

    if (main !== undefined && (typeof main !== "string" || !/^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[^\\:\0]+\.m?js$/.test(main)))
      bad(t("main muss ein relativer Pfad zu einer .js-Datei im Erweiterungsordner sein"));
    if (permissions !== undefined) {
      if (!isObj(permissions) || (permissions.process !== undefined && typeof permissions.process !== "boolean"))
        bad(t("permissions.process muss true oder false sein"));
    }
    const events = activationEvents ?? [];
    if (!Array.isArray(events) || !events.every((e) => typeof e === "string" && (e === "onStartup" || /^onLanguage:.+/.test(e))))
      bad(t("activationEvents darf nur onStartup und onLanguage:<id> enthalten"));

    const extra = (o: Record<string, unknown>, known: string[], path: string) => {
      for (const k of Object.keys(o)) if (!known.includes(k)) warnings.push(t("Unbekanntes Feld {path}{k} wird ignoriert", { path, k }));
    };
    extra(co, FIELDS.contributes, "contributes.");
    const commands: CommandDecl[] = items(co, "commands").map((o, i) => {
      const path = `contributes.commands[${i}].`;
      extra(o, FIELDS.commands, path);
      return { id: local(o, path), title: text(o, "title", path, 80)!, icon: text(o, "icon", path, 64, true) };
    });
    const panels: PanelDecl[] = items(co, "panels").map((o, i) => {
      const path = `contributes.panels[${i}].`;
      extra(o, FIELDS.panels, path);
      const area = o.area ?? "right";
      if (typeof area !== "string" || !AREAS.includes(area)) bad(t("{path}area muss left, right, bottom oder editor sein", { path }));
      return { id: local(o, path), title: text(o, "title", path, 40)!, icon: text(o, "icon", path, 64, true), area: area as PanelDecl["area"] };
    });
    const keybindings: KeybindingDecl[] = items(co, "keybindings").map((o, i) => {
      const path = `contributes.keybindings[${i}].`;
      extra(o, FIELDS.keybindings, path);
      const command = text(o, "command", path, 32)!;
      const spec = text(o, "key", path, 40)!;
      const wrong = checkKey(spec);
      if (wrong) bad(wrong);
      if (CORE_KEYS.some((k) => canonKey(k) === canonKey(spec))) warnings.push(t("Kürzel {spec} ist vom Editor belegt und wird nicht ausgelöst", { spec }));
      if (!commands.some((c) => c.id === command)) bad(t("{path}command „{command}“ ist kein Befehl dieser Erweiterung", { path, command }));
      return { command, key: spec };
    });
    // Endungen mit Punkt, klein verglichen (Foo.PNG gehoert zu .png).
    const dots = (o: Record<string, unknown>, k: string, path: string, need: boolean): string[] | undefined => {
      const v = o[k];
      if (v === undefined && !need) return undefined;
      if (!Array.isArray(v) || (need && !v.length) || !v.every((x) => typeof x === "string" && /^\.[^/\\]+$/.test(x)))
        bad(t("{path}{k} muss eine Liste von Endungen mit Punkt sein, z. B. [\".png\"]", { path, k }));
      return (v as string[]).map((x) => x.toLowerCase());
    };
    const languages: LanguageDecl[] = items(co, "languages").map((o, i) => {
      const path = `contributes.languages[${i}].`;
      extra(o, FIELDS.languages, path);
      const filenames = o.filenames;
      if (filenames !== undefined && (!Array.isArray(filenames) || !filenames.every((x) => typeof x === "string" && x && !/[\\/]/.test(x))))
        bad(t("{path}filenames muss eine Liste von Dateinamen sein", { path }));
      const file = (v: unknown, k: string) => {
        if (typeof v !== "string" || !REL.test(v)) bad(t("{path}{k} muss ein relativer Pfad im Erweiterungsordner sein", { path, k }));
        return v as string;
      };
      const scope = (v: unknown, k: string) => {
        if (typeof v !== "string" || !SCOPE.test(v)) bad(t("{path}{k} muss ein scopeName wie source.nix sein", { path, k }));
        return v as string;
      };
      let grammar: LanguageDecl["grammar"];
      if (o.grammar !== undefined) {
        if (!isObj(o.grammar)) bad(t("{path}grammar muss ein Objekt sein", { path }));
        const g = o.grammar as Record<string, unknown>;
        extra(g, FIELDS.grammar, `${path}grammar.`);
        const embedded = g.embedded ?? {};
        if (!isObj(embedded)) bad(t("{path}grammar.embedded muss scopeName auf Pfad abbilden", { path }));
        grammar = {
          path: file(g.path, "grammar.path"),
          scopeName: scope(g.scopeName, "grammar.scopeName"),
          embedded: Object.fromEntries(Object.entries(embedded as object).map(([k, v]) => [scope(k, "grammar.embedded"), file(v, "grammar.embedded")])),
        };
      }
      const configuration = o.configuration === undefined ? undefined : file(o.configuration, "configuration");
      return { id: local(o, path), title: text(o, "title", path, 40)!, extensions: dots(o, "extensions", path, false), filenames: filenames as string[] | undefined, grammar, configuration };
    });
    const viewers: ViewerDecl[] = items(co, "viewers").map((o, i) => {
      const path = `contributes.viewers[${i}].`;
      extra(o, FIELDS.viewers, path);
      return { id: local(o, path), title: text(o, "title", path, 40)!, extensions: dots(o, "extensions", path, true)! };
    });
    dup(languages.map((l) => l.id), "contributes.languages");
    dup(viewers.map((v) => v.id), "contributes.viewers");
    dup(commands.map((c) => c.id), "contributes.commands");
    dup(panels.map((p) => p.id), "contributes.panels");
    // Dieselben Regeln prueft Rust noch einmal (plugin_mcp.rs), es liest das Manifest selbst.
    const mcpTools: McpToolDecl[] = items(co, "mcpTools").map((o, i) => {
      const path = `contributes.mcpTools[${i}].`;
      extra(o, FIELDS.mcpTools, path);
      const name = text(o, "name", path, 16)!;
      if (!/^[a-z0-9_]+$/.test(name)) bad(t("{path}name darf nur a–z, 0–9 und _ enthalten", { path }));
      if (!isObj(o.inputSchema) || o.inputSchema.type !== "object") bad(t("{path}inputSchema muss ein JSON-Schema mit type \"object\" sein", { path }));
      if (typeof o.readOnly !== "boolean") bad(t("{path}readOnly muss true oder false sein", { path }));
      return { name, description: text(o, "description", path, 1000)!, inputSchema: o.inputSchema as Record<string, unknown>, readOnly: o.readOnly as boolean };
    });
    dup(mcpTools.map((x) => x.name), "contributes.mcpTools");
    const servers = languageServers(co, extra);
    if (main === undefined && (commands.length || panels.length || mcpTools.length)) warnings.push(t("Befehle, Panels und Werkzeuge ohne main haben keine Wirkung"));

    const manifest: Manifest = {
      ...m,
      manifestVersion: 2,
      main: main as string | undefined,
      permissions: permissions as Manifest["permissions"],
      activationEvents: events as string[],
      contributes: { ...m.contributes, commands, panels, keybindings, languages, viewers, mcpTools, languageServers: servers },
    };
    return { manifest, warnings };
  } catch (e) {
    if (e instanceof Invalid) return { error: t("Manifest ungültig: {message}", { message: e.message }) };
    throw e;
  }
}

/** Befund von app_plugin_check (plugin_dev.rs): Manifesttext (falls lesbar) und was Rust am Ordner fand. */
export type FolderReport = { manifest: string | null; errors: string[]; rule?: string | null; warnings: string[] };

/** Ordnerbefunde um die des Manifests ergaenzen (dieselben Regeln wie beim Laden). */
export function folderFindings({ manifest, errors, rule, warnings }: FolderReport): { errors: string[]; warnings: string[] } {
  const p = manifest === null ? null : parsePluginManifest(manifest);
  const uniq = (...list: string[]) => [...new Set(list)];
  if (!p) return { errors: uniq(...errors), warnings: uniq(...warnings) };
  if ("error" in p) return { errors: uniq(p.error, ...errors), warnings: uniq(...warnings) };
  return { errors: uniq(...(rule ? [rule] : []), ...errors), warnings: uniq(...p.warnings, ...warnings) };
}

/** Fuer die URL und die Anzeige: panelId im Layout. */
export const panelKey = (plugin: string, panel: string) => `plugin:${plugin}/${panel}`;
/** "plugin:<id>/<panel>" -> [id, panel]; null bei anderen Panels. */
export function splitPanelKey(key: string): [string, string] | null {
  const m = /^plugin:([^/]+)\/(.+)$/.exec(key);
  return m ? [m[1], m[2]] : null;
}
