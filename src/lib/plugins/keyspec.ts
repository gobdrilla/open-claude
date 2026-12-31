// Kuerzel wie "Mod+Shift+V" pruefen und gegen Tastenereignisse halten. Eigenes Modul, weil Manifestpruefung und
// Befehlstabelle (keys.logic.ts) es beide brauchen.
import { t } from "../i18n.ts";

const MODS = ["mod", "ctrl", "alt", "shift", "meta"];
const NAMED = new Set([
  "Enter", "Escape", "Tab", "Space", "Backspace", "Delete", "Insert", "Home", "End", "PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft",
  "ArrowRight", "Comma", "Period", "Slash", "Backslash", "Semicolon", "Quote", "BracketLeft", "BracketRight", "Minus", "Equal", "Backquote",
]);
/** Fehlertext zu einem Kuerzel wie "Mod+Shift+V" oder null. Tasten sind Scan-Code-Namen; ohne Mod/Ctrl/Alt/Meta nur F-Tasten.
 *  `altText`: Alt auf Zeichentasten erlauben (User ausserhalb macOS). */
export function checkKey(spec: string, altText = false): string | null {
  const parts = spec.split("+").map((s) => s.trim());
  const key = parts.pop() ?? "";
  const mods = parts.map((p) => p.toLowerCase());
  if (!mods.every((m) => MODS.includes(m)) || new Set(mods).size !== mods.length)
    return t("Kürzel „{spec}“: Zusatztasten nur Mod, Ctrl, Alt, Shift, Meta, je einmal", { spec });
  const fkey = /^F([1-9]|1\d|2[0-4])$/.test(key);
  if (!(/^[A-Za-z0-9]$/.test(key) || fkey || NAMED.has(key))) return t("Kürzel „{spec}“: unbekannte Taste „{key}“", { spec, key });
  if (!fkey && !mods.some((m) => m !== "shift")) return t("Kürzel „{spec}“ braucht Mod, Ctrl, Alt oder Meta (nur F-Tasten gehen ohne)", { spec });
  // Native Kuerzel: niemand ruft preventDefault, sie liefen doppelt (CodeMirror nutzt copy/paste-Ereignisse, Eingabefelder ihre eigenen Tasten).
  const primary = mods.some((m) => m === "mod" || m === "ctrl" || m === "meta");
  const k = key.toUpperCase();
  if (primary && (["C", "V", "X", "A", "Z", "Y"].includes(k) || ["BACKSPACE", "DELETE"].includes(k) || k.startsWith("ARROW")))
    return t("Kürzel „{spec}“ gehört dem System (Kopieren, Einfügen, Bearbeiten, Cursor)", { spec });
  // AltGr (Windows: Strg+Alt) und Alt auf dem Mac erzeugen Zeichen wie @ { €.
  const printable = /^[A-Za-z0-9]$/.test(key) || ["Comma", "Period", "Slash", "Backslash", "Semicolon", "Quote", "BracketLeft", "BracketRight", "Minus", "Equal", "Backquote"].includes(key);
  if (!altText && mods.includes("alt") && printable && !(mods.includes("meta") && !mods.includes("ctrl") && !mods.includes("mod")))
    return t("Kürzel „{spec}“ mit Alt auf einer Zeichentaste tippt auf manchen Tastaturen Zeichen (@, {, €)", { spec });
  return null;
}

/** "Mod+Shift+V" gegen ein Tastenereignis (Scan-Codes, QWERTZ-fest). Mod = Cmd auf macOS, sonst Strg. */
export function matchKey(spec: string, e: Pick<KeyboardEvent, "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">, mac: boolean): boolean {
  const parts = spec.split("+").map((s) => s.trim());
  const key = parts.pop() ?? "";
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const code = /^[A-Za-z]$/.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : key;
  const want = (m: string) => mods.has(m);
  const ctrl = want("ctrl") || (want("mod") && !mac);
  const meta = want("meta") || (want("mod") && mac);
  return e.code === code && e.ctrlKey === ctrl && e.metaKey === meta && e.altKey === want("alt") && e.shiftKey === want("shift");
}
