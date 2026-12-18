// Runtime state of app extensions: built-ins bundled from src/extensions, user ones from <app_data_dir>/extensions (ext_scan).
// Global values live in the store (settings.json, key "extensions"), per-project values in the local git config ocui.ext.<id>.<key>.
import { t } from "./i18n.ts";
import { invoke } from "@tauri-apps/api/core";
import type { Store } from "@tauri-apps/plugin-store";
import { compileLinker, resolve, serial, type Linker, type Manifest, type Values } from "./extensions.logic.ts";
import { parsePluginManifest } from "./plugins/manifest.ts";

/** plugin: installiert nach <app_data_dir>/plugins (API v2, kann Code haben); user: v1-Ordner extensions/ (nur deklarativ). */
export type Entry = {
  key: string;
  source: "builtin" | "user" | "plugin";
  dir?: string;
  manifest?: Manifest;
  error?: string;
  warnings: string[];
  /** Nur plugin: Ordnername (= id), Cache-Brecher der URL und Datenordner (ctx.plugin.dataDir). */
  folder?: string;
  rev?: string;
  dataDir?: string;
  /** Nur plugin: Ordnername ist eine gueltige id, "Entfernen" ist moeglich. */
  removable?: boolean;
};
type PluginFile = { dir: string; id: string; text: string | null; error: string | null; rev: string; data_dir: string; removable: boolean };
type RepoValues = Record<string, Record<string, string>>;

const BUILTIN = import.meta.glob("/src/extensions/*/manifest.json", { eager: true, query: "?raw", import: "default" }) as Record<string, string>;

export const exts = $state({
  list: [] as Entry[],
  enabled: {} as Record<string, boolean>,
  settings: {} as Record<string, Values>,
  /** Per-project values by repo path, loaded with loadRepo. */
  repo: {} as Record<string, RepoValues>,
  scanning: false,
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
  await rescan();
}

/** Built-ins first: on the same id the built-in wins, the user one shows "ID schon vergeben". */
export async function rescan() {
  exts.scanning = true;
  const list: Entry[] = Object.entries(BUILTIN).map(([path, text]) => entry(path, "builtin", text));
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
  exts.list = list;
  exts.scanning = false;
  listChanged();
}

function entry(key: string, source: Entry["source"], text: string, dir?: string): Entry {
  const r = parsePluginManifest(text);
  if ("error" in r) return { key, source, dir, error: r.error, warnings: [] };
  // Code liefert nur das Schema plugin:// aus dem Plugin-Ordner; das v1-Verzeichnis bleibt deklarativ.
  if (source !== "plugin" && r.manifest.main) return { key, source, dir, error: t("Erweiterungen mit Code werden noch nicht unterstützt"), warnings: [] };
  return { key, source, dir, manifest: r.manifest, warnings: r.warnings };
}

/** Built-ins default to on (Jira stays inert without a URL), user extensions to off until switched on deliberately. */
export const isOn = (e: Entry) => !!e.manifest && !e.error && (exts.enabled[e.manifest.id] ?? e.source === "builtin");
export const active = () => exts.list.filter(isOn).map((e) => e.manifest!);

const save = () => store?.set("extensions", $state.snapshot({ enabled: exts.enabled, settings: exts.settings }));

export function setEnabled(id: string, on: boolean) {
  exts.enabled[id] = on;
  save();
  listChanged();
}

/** Plugin aus einem Ordner installieren (Rust fragt nativ, prueft und kopiert); neu installierte sind aus. Liefert die id, null bei Abbruch. */
export async function installPlugin(src: string): Promise<string | null> {
  const id = await invoke<string | null>("app_plugin_install", { src });
  if (id) await rescan();
  return id;
}

/** Installiertes Plugin samt Datenordner entfernen; vorher ausschalten, Rust beendet seine Programme und wartet darauf. */
export async function removePlugin(folder: string) {
  // Erst stoppen: ein laufendes Plugin koennte sonst waehrend des Entfernens Programme starten (Freigabedialog mittendrin).
  setEnabled(folder, false);
  try {
    await invoke("app_plugin_remove", { id: folder });
  } finally {
    // Auch nach einem Fehler (Ordner halb weg): Schalter und Speicher aufraeumen, die Liste zeigt den Rest.
    delete exts.enabled[folder];
    save();
    // shortcut: storage.project liegt im localStorage (Kontingent mit der App geteilt); mit 3.3 in einen Rust-Speicher je Plugin verlegen.
    try {
      for (const k of Object.keys(localStorage)) if (k.startsWith(`plugin-kv:${folder}:`)) localStorage.removeItem(k);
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
