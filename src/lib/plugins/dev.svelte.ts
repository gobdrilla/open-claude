// "Aus Ordner entwickeln" (src-tauri/src/plugin_dev.rs): Rust beobachtet den Ordner und meldet "plugin-dev"; hier wird der neue
// Stand geprueft, uebernommen und eine aktive Erweiterung neu aktiviert.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { t } from "../i18n.ts";
import { exts, isOn, rescan, watchers } from "../extensions.svelte.ts";
import { serial } from "../extensions.logic.ts";
import { folderFindings } from "./manifest.ts";
import { ensureActive, plugins, stop } from "./host.svelte.ts";

export type Dev = { id: string; src: string; pending: string | null; error: string };
export const dev = $state({ list: [] as Dev[] });

const queue = serial();
/** Zuletzt gemeldeter Fehler je Erweiterung: die Leiste meldet ihn einmal, die Einstellungen zeigen ihn dauerhaft. */
const told = new Map<string, string>();

/** Stand holen und Vorgemerktes uebernehmen; auch nach einem Reload der Seite. */
export const refreshDev = () =>
  queue(async () => {
    dev.list = await invoke<Dev[]>("app_plugin_dev_list");
    for (const d of dev.list) if (d.pending !== null) await apply(d.id, d.pending);
    dev.list = await invoke<Dev[]>("app_plugin_dev_list");
    for (const d of dev.list) {
      if (d.error && told.get(d.id) !== d.error) {
        plugins.notice = t("Entwicklung „{id}“: {message}", { id: d.id, message: d.error });
        plugins.noticeKind = "error";
      }
      told.set(d.id, d.error);
    }
  });

async function apply(id: string, text: string) {
  const error = folderFindings({ manifest: text, errors: [], warnings: [] }).errors[0] ?? null;
  // Vor rescan: der stoppt die laufende Instanz und loescht ihren Zustand.
  const was = plugins.status[id]?.phase;
  // Ein Fehler steht danach in app_plugin_dev_list.
  if (!(await invoke<boolean>("app_plugin_dev_apply", { id, text, error }).catch(() => false))) return;
  await rescan();
  if (!was || !exts.list.some((e) => e.folder === id && isOn(e))) return;
  // Gescheiterte Aktivierung: stop() laesst auch offene Panels neu einhaengen.
  if (was === "error") await stop(id);
  // Fehler meldet der Host selbst; die naechste Aenderung versucht es wieder.
  void ensureActive(id).catch(() => {});
}

/** Liefert die id, null bei Abbruch. */
export async function developFolder(src: string): Promise<string | null> {
  const id = await invoke<string | null>("app_plugin_dev", { src });
  if (id) await rescan();
  return id;
}

export async function stopDev(id: string) {
  await invoke("app_plugin_dev_stop", { id });
  await refreshDev();
}

/** Einmal nach initPlugins. */
export function initDev() {
  // Jedes Neueinlesen (Installieren aus Ordner oder Git, Update, Entfernen) kann eine Verbindung geloest haben.
  watchers.list.add(() => void refreshDev().catch(console.error));
  void listen("plugin-dev", () => void refreshDev().catch(console.error)).then(() => refreshDev());
}
