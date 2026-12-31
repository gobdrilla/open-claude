// Eine Pruefung fuer Einstellungen, Claude (extension_check) und den Entwicklungsmodus: Ordnerregeln aus Rust (plugin_dev.rs)
// plus die Feldregeln, die auch beim Laden gelten (manifest.ts).
import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n.ts";
import { exts } from "../extensions.svelte.ts";
import { folderFindings, parsePluginManifest, type FolderReport } from "./manifest.ts";

export async function checkFolder(src: string): Promise<{ errors: string[]; warnings: string[] }> {
  const report = await invoke<FolderReport>("app_plugin_check", { src });
  const out = folderFindings(report);
  const p = report.manifest === null ? null : parsePluginManifest(report.manifest);
  if (p && !("error" in p) && exts.list.some((e) => e.source === "builtin" && e.manifest?.id === p.manifest.id)) out.errors.push(t("ID schon vergeben"));
  return out;
}

/** Text fuer Claude: ein Befund je Zeile. */
export async function checkText(src: string): Promise<string> {
  const { errors, warnings } = await checkFolder(src);
  const lines = [...errors.map((e) => `${t("Fehler")}: ${e}`), ...warnings.map((w) => `${t("Warnung")}: ${w}`)];
  return lines.join("\n") || t("Keine Probleme");
}
