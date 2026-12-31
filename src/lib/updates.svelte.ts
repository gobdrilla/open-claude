// Update-Pruefung und fehlende Voraussetzungen; die Titelleiste und die Einstellungen lesen updates.
import { invoke } from "@tauri-apps/api/core";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { t } from "./i18n.ts";
import { notices } from "./notices.svelte.ts";

export const updates = $state({
  update: null as Update | null,
  updating: false,
  checking: false,
  missing: [] as string[],
  installingDeps: false,
});

// Neue Version aus GitHub-Releases, beim Start und alle 4 h; Fehler (offline, Dev-Build) still ignorieren.
/** Returns the result message for a manual check (shown in the settings dialog). */
export async function checkUpdate(manual = false) {
  if (updates.updating || updates.checking) return "";
  updates.checking = true;
  try {
    updates.update = (await check()) ?? updates.update;
    return manual && !updates.update ? t("L'Atelier ist aktuell.") : "";
  } catch (e) {
    return manual ? t("Update-Prüfung fehlgeschlagen: {e}", { e: String(e) }) : "";
  } finally {
    updates.checking = false;
  }
}

export function installUpdateCheck() {
  checkUpdate();
  const id = setInterval(checkUpdate, 4 * 60 * 60 * 1000);
  return () => clearInterval(id);
}

// Fehlende Voraussetzungen (claude, unter Windows Git): Knopf in der Titelleiste installiert sie.
export const DEPS: Record<string, string> = { claude: "Claude Code", git: "Git" };
export async function loadMissing() {
  updates.missing = await invoke<string[]>("deps_missing").catch(() => []);
}
export async function installDeps() {
  updates.installingDeps = true;
  for (const name of updates.missing) {
    try {
      notices.okNotice = (await invoke<string>("deps_install", { name })) || t("{name} installiert.", { name: DEPS[name] });
    } catch (e) {
      notices.notice = String(e);
      break;
    }
  }
  updates.missing = await invoke<string[]>("deps_missing").catch(() => updates.missing);
  updates.installingDeps = false;
}
