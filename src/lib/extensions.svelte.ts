// Runtime state of app extensions: built-ins bundled from src/extensions, user ones from <app_data_dir>/extensions (ext_scan).
// Global values live in the store (settings.json, key "extensions"), per-project values in the local git config ocui.ext.<id>.<key>.
import { t } from "./i18n.ts";
import { invoke } from "@tauri-apps/api/core";
import { appDataDir, join } from "@tauri-apps/api/path";
import type { Store } from "./settings.ts";
import { compileLinker, lspPrefs, resolve, serial, type Linker, type Manifest, type Values } from "./extensions.logic.ts";
import { parsePluginManifest } from "./plugins/manifest.ts";
import { safeMode } from "./safemode.ts";

/** plugin: installiert nach <app_data_dir>/plugins (API v2, kann Code haben); user: v1-Ordner extensions/ (nur deklarativ). */
export type Entry = {
  key: string;
  source: "builtin" | "user" | "plugin";
  dir?: string;
  manifest?: Manifest;
  error?: string;
  warnings: string[];
  /** Nur plugin: Ordnername (= id) und Cache-Brecher der URL. dataDir (ctx.plugin.dataDir) haben auch Mitgelieferte. */
  folder?: string;
  rev?: string;
  dataDir?: string;
  /** Nur plugin: Ordnername ist eine gueltige id, "Entfernen" ist moeglich. */
  removable?: boolean;
};
type PluginFile = { dir: string; id: string; text: string | null; error: string | null; rev: string; data_dir: string; removable: boolean };
type RepoValues = Record<string, Record<string, string>>;
/** Git-Quelle eines Plugins (plugins.lock.json): URL, Ref (leer = Standardzweig) und die gepinnte Commit-SHA. */
export type Pin = { url: string; ref: string; sha: string };
/** Empfehlung eines Projekts (.atelier/plugins.json); sha leer = nicht gepinnt. */
export type Rec = Pin & { installed?: boolean };

const BUILTIN = import.meta.glob("/src/extensions/*/manifest.json", { eager: true, query: "?raw", import: "default" }) as Record<string, string>;

export const exts = $state({
  list: [] as Entry[],
  enabled: {} as Record<string, boolean>,
  settings: {} as Record<string, Values>,
  /** Per-project values by repo path, loaded with loadRepo. */
  repo: {} as Record<string, RepoValues>,
  scanning: false,
  /** Plugin-id -> Git-Quelle. */
  pins: {} as Record<string, Pin>,
  /** Plugin-id -> neuer Commit auf dem Ref (Hinweis, installiert wird nie von selbst). */
  updates: {} as Record<string, string>,
  checking: false,
  /** Empfehlungen des geoeffneten Projekts, die noch nicht installiert sind; ignored = Hinweis abgewiesen. */
  recs: { repo: "", list: [] as Rec[], ignored: false },
  /** Einstellungen sollen auf dem Reiter Erweiterungen oeffnen (Hinweis auf Empfehlungen). */
  showTab: false,
});

let store: Store | null = null;

/** Hoerer fuer die Plugin-Laufzeit (plugins/host.svelte.ts): list = Liste oder an/aus geaendert, setting = Wert geaendert (repo nur bei Projektwert). */
export const watchers = { list: new Set<() => void>(), setting: new Set<(id: string, key: string, repo?: string) => void>() };
// Ein Fehler im Hoerer (Plugin-Code) darf nie in den Aufrufer laufen.
const each = <A extends unknown[]>(set: Set<(...a: A) => void>, ...a: A) =>
  set.forEach((f) => {
    try {
      f(...a);
    } catch (e) {
      console.error(e);
    }
  });
const listChanged = () => each(watchers.list);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export async function initExtensions(s: Store) {
  store = s;
  // A broken store value is ignored: defaults apply.
  const v = await s.get<unknown>("extensions").catch(() => null);
  if (isObj(v)) {
    if (isObj(v.enabled)) exts.enabled = Object.fromEntries(Object.entries(v.enabled).filter(([, b]) => typeof b === "boolean")) as Record<string, boolean>;
    if (isObj(v.settings))
      exts.settings = Object.fromEntries(
        Object.entries(v.settings)
          .filter(([, o]) => isObj(o))
          .map(([id, o]) => [id, Object.fromEntries(Object.entries(o as object).filter(([, x]) => typeof x === "string" || typeof x === "boolean"))]),
      );
  }
  try {
    const saved = JSON.parse(localStorage.getItem(UPDATES) ?? "{}");
    if (isObj(saved)) exts.updates = Object.fromEntries(Object.entries(saved).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  } catch {
    // Kein oder kaputter Speicher: der naechste Check fuellt die Liste neu.
  }
  await adoptLspPrefs();
  await rescan();
  // Einmal pro App-Start, hoechstens alle 24 h; Fehler (offline) sind hier still.
  void checkUpdates(false);
}

/** Einmalig (bis 6.8 Einstellungen des Editors): uebernehmen, erst nach dem Speichern die alten Schluessel entfernen. */
async function adoptLspPrefs() {
  const keys = ["inlay", "lens", "format"].map((k) => `editor:${k}`);
  try {
    if (keys.every((k) => localStorage.getItem(k) === null)) return;
    exts.settings.lsp = lspPrefs((k) => localStorage.getItem(k), exts.settings.lsp);
    await save();
    for (const k of keys) localStorage.removeItem(k);
  } catch (e) {
    // Der naechste Start versucht es wieder.
    console.error(e);
  }
}

/** Built-ins first: on the same id the built-in wins, the user one shows "ID schon vergeben". */
export async function rescan() {
  exts.scanning = true;
  const list: Entry[] = Object.entries(BUILTIN).map(([path, text]) => entry(path, "builtin", text));
  // Wie plugins.rs data_dir; fuer installierte liefert Rust den Pfad mit.
  for (const e of list) if (e.manifest) e.dataDir = await appDataDir().then((d) => join(d, "plugin-data", e.manifest!.id)).catch(() => undefined);
  // Scan failure: only the built-ins, no error toast (nothing is lost).
  const files = await invoke<{ dir: string; text: string | null; error: string | null }[]>("ext_scan").catch(() => []);
  for (const f of files) {
    const e = f.error ? { key: f.dir, source: "user" as const, dir: f.dir, error: f.error, warnings: [] } : entry(f.dir, "user", f.text ?? "", f.dir);
    if (e.manifest && list.some((x) => x.manifest?.id === e.manifest!.id)) e.error = t("ID schon vergeben");
    list.push(e);
  }
  // Plugins (API v2): Ordnername = id; was Rust schon ablehnt, kommt mit Fehlertext.
  const plugins = await invoke<PluginFile[]>("app_plugins_list").catch(() => []);
  for (const p of plugins) {
    const e = p.error ? { key: p.dir, source: "plugin" as const, dir: p.dir, error: p.error, warnings: [] } : entry(p.dir, "plugin", p.text ?? "", p.dir);
    Object.assign(e, { folder: p.id, rev: p.rev, dataDir: p.data_dir, removable: p.removable });
    if (e.manifest && list.some((x) => x.manifest?.id === e.manifest!.id)) e.error = t("ID schon vergeben");
    list.push(e);
  }
  exts.pins = await invoke<Record<string, Pin>>("app_plugin_pins").catch(() => ({}));
  // Hinweise nur fuer noch installierte Git-Plugins mit anderem Stand.
  exts.updates = Object.fromEntries(Object.entries(exts.updates).filter(([id, sha]) => exts.pins[id] && exts.pins[id].sha !== sha));
  exts.recs.list = exts.recs.list.map((r) => ({ ...r, installed: Object.values(exts.pins).some((p) => p.url === r.url) }));
  exts.list = list;
  exts.scanning = false;
  listChanged();
}

function entry(key: string, source: Entry["source"], text: string, dir?: string): Entry {
  const r = parsePluginManifest(text);
  if ("error" in r) return { key, source, dir, error: r.error, warnings: [] };
  // Code kommt nur aus dem App-Build oder ueber plugin:// aus dem Plugin-Ordner; das v1-Verzeichnis bleibt deklarativ.
  if (source === "user" && r.manifest.main) return { key, source, dir, error: t("Code läuft nicht aus dem alten Ordner extensions/. Diesen Ordner über „Aus Ordner installieren“ hinzufügen."), warnings: [] };
  return { key, source, dir, manifest: source === "builtin" ? translated(r.manifest) : r.manifest, warnings: r.warnings };
}

/** Mitgelieferte Manifeste sind deutsch wie der Code; t() liefert die uebrigen Sprachen. */
const translated = (m: Manifest): Manifest => ({
  ...m,
  name: t(m.name),
  description: m.description && t(m.description),
  contributes: {
    ...m.contributes,
    commands: m.contributes.commands?.map((c) => ({ ...c, title: t(c.title) })),
    settings: m.contributes.settings.map((s) => ({ ...s, title: t(s.title), description: s.description && t(s.description) })),
  },
});

const OFF_BY_DEFAULT = new Set(["extras"]);
/** Built-ins default to on (Jira stays inert without a URL) unless listed above; user extensions are off until switched on. */
// Abgesichert ist keine an; die gespeicherten Schalter bleiben.
export const isSet = (e: Entry) => !!e.manifest && !e.error && (exts.enabled[e.manifest.id] ?? (e.source === "builtin" && !OFF_BY_DEFAULT.has(e.manifest.id)));
export const isOn = (e: Entry) => !safeMode && isSet(e);
export const active = () => exts.list.filter(isOn).map((e) => e.manifest!);

const save = () => store?.set("extensions", $state.snapshot({ enabled: exts.enabled, settings: exts.settings }));

export function setEnabled(id: string, on: boolean) {
  exts.enabled[id] = on;
  save();
  listChanged();
}

/** Plugin aus einem Ordner installieren (Rust fragt, prueft und kopiert); neu installierte sind aus. Liefert die id, null bei Abbruch. */
export async function installPlugin(src: string): Promise<string | null> {
  const id = await invoke<string | null>("app_plugin_install", { src });
  if (id) await rescan();
  return id;
}

/** Aus Git installieren (Rust klont, fragt, pinnt die SHA); sha optional. Liefert die id, null bei Abbruch. */
export async function installGit(url: string, ref: string, sha = ""): Promise<string | null> {
  const id = await invoke<string | null>("app_plugin_install_git", { url: url.trim(), gitRef: ref.trim(), sha });
  if (id) await rescan();
  return id;
}

/** Git-Plugin auf den neuen Stand seines Refs bringen (Rust zeigt die Aenderungen nativ). Liefert die id, null bei Abbruch. */
export async function updatePlugin(id: string): Promise<string | null> {
  const r = await invoke<string | null>("app_plugin_update_git", { id });
  if (r) await rescan();
  return r;
}

const LAST_CHECK = "plugin-update-check";
const UPDATES = "plugin-updates";

/** git ls-remote je Git-Plugin. Ohne force hoechstens einmal in 24 h. Liefert eine Fehlermeldung (leer = ok). */
export async function checkUpdates(force: boolean): Promise<string> {
  if (exts.checking) return "";
  try {
    if (!force && Date.now() - Number(localStorage.getItem(LAST_CHECK) ?? 0) < 864e5) return "";
  } catch {
    return "";
  }
  if (!Object.keys(exts.pins).length) return "";
  exts.checking = true;
  try {
    const res = await invoke<{ id: string; sha: string | null; error: string | null }[]>("app_plugin_updates");
    // Nicht erreichbar: der bisherige Hinweis dieses Plugins bleibt stehen.
    exts.updates = Object.fromEntries(res.map((r) => [r.id, r.error ? exts.updates[r.id] : r.sha]).filter(([, sha]) => sha) as [string, string][]);
    const failed = res.filter((r) => r.error);
    try {
      localStorage.setItem(UPDATES, JSON.stringify(exts.updates));
      if (failed.length < res.length) localStorage.setItem(LAST_CHECK, String(Date.now()));
    } catch {
      // Ohne Speicher gilt der Hinweis nur bis zum Neustart.
    }
    return failed.length ? t("Nicht erreichbar: {ids}", { ids: failed.map((r) => r.id).join(", ") }) : "";
  } catch (e) {
    return String(e);
  } finally {
    exts.checking = false;
  }
}

const IGNORED = "plugin-recs-ignored";
const sig = (l: Rec[]) => l.map((r) => [r.url, r.ref, r.sha].join("#")).join("|");
const ignoredMap = (): Record<string, string> => {
  try {
    const m = JSON.parse(localStorage.getItem(IGNORED) ?? "{}");
    return isObj(m) ? (m as Record<string, string>) : {};
  } catch {
    return {};
  }
};

/** Noch nicht installierte Empfehlungen des Projekts. */
export const pendingRecs = () => exts.recs.list.filter((r) => !r.installed);

let recsFor = "";
/** Empfehlungen aus <repo>/.atelier/plugins.json laden (nie installieren); der Hinweis erscheint nicht, wenn genau diese Liste ignoriert wurde. */
export async function loadRecs(repo: string) {
  recsFor = repo;
  const list = repo ? await invoke<Rec[]>("app_plugin_recs", { repo }).catch(() => []) : [];
  // Projektwechsel waehrend des Ladens: die Antwort gehoert zu einem alten Projekt.
  if (recsFor !== repo) return;
  exts.recs = { repo, list, ignored: !!list.length && ignoredMap()[repo] === sig(list) };
}

/** "Ignorieren": merkt sich die aktuelle Liste fuer dieses Projekt; aendert sie sich, erscheint der Hinweis wieder. */
export function ignoreRecs() {
  exts.recs.ignored = true;
  try {
    localStorage.setItem(IGNORED, JSON.stringify({ ...ignoredMap(), [exts.recs.repo]: sig(exts.recs.list) }));
  } catch {
    // Ohne Speicher gilt das Ignorieren bis zum Neustart.
  }
}

/** Installiertes Plugin samt Datenordner entfernen; vorher ausschalten, Rust beendet seine Programme und wartet darauf. */
export async function removePlugin(folder: string) {
  // Ein Ordner mit der id einer mitgelieferten war nie an; deren Schalter und Speicher gehoeren ihm nicht.
  const shadow = exts.list.some((e) => e.source === "builtin" && e.manifest?.id === folder);
  // Erst stoppen: ein laufendes Plugin koennte sonst waehrend des Entfernens Programme starten (Freigabedialog mittendrin).
  if (!shadow) setEnabled(folder, false);
  try {
    await invoke("app_plugin_remove", { id: folder });
  } finally {
    // Auch nach einem Fehler (Ordner halb weg): Schalter und Speicher aufraeumen, die Liste zeigt den Rest.
    if (!shadow) delete exts.enabled[folder];
    save();
    // shortcut: storage.project liegt im localStorage (Kontingent mit der App geteilt); mit 3.3 in einen Rust-Speicher je Plugin verlegen.
    try {
      if (!shadow) for (const k of Object.keys(localStorage)) if (k.startsWith(`plugin-kv:${folder}:`)) localStorage.removeItem(k);
    } catch {
      // Ohne localStorage gab es nichts zu loeschen.
    }
    await rescan();
  }
}

/** Empty string removes the global value, so the manifest default applies again. */
export function setGlobal(id: string, key: string, v: string | boolean) {
  const cur = { ...exts.settings[id] };
  if (v === "") delete cur[key];
  else cur[key] = v;
  exts.settings[id] = cur;
  save();
  each(watchers.setting, id, key);
}

/** Reads ocui.ext.* of this repo; on failure only global values apply. */
export async function loadRepo(repo: string) {
  const rows = await invoke<[string, string, string][]>("git_ext_get", { repo }).catch(() => []);
  const vals: RepoValues = {};
  for (const [id, key, value] of rows) (vals[id] ??= {})[key] = value;
  exts.repo[repo] = vals;
}

const writes = serial();

/** null or "" removes the project value. */
export async function setRepo(repo: string, id: string, key: string, v: string | null) {
  await writes(() => invoke("git_ext_set", { repo, id, key, value: v || null }));
  await loadRepo(repo);
  each(watchers.setting, id, key, repo);
}

/** Link matchers of the enabled extensions for this repo; call inside $derived so it recompiles only when settings change. */
export function linkers(repo: string): Linker[] {
  const out: Linker[] = [];
  for (const m of active()) {
    const v = resolve(m.contributes.settings, exts.settings[m.id] ?? {}, exts.repo[repo]?.[m.id] ?? {});
    for (const p of m.contributes.linkProviders) {
      const l = compileLinker(p, v);
      if (l && typeof l !== "string") out.push(l);
    }
  }
  return out;
}
