import { t } from "./i18n.ts";

/** Berechtigungsmodi von claude in Umschalt+Tab-Reihenfolge; Label wie frueher im Chat. */
export const MODES = [
  [t("Manuell"), "default"],
  [t("Edits annehmen"), "acceptEdits"],
  ["Plan", "plan"],
  ["Auto", "auto"],
  [t("Nicht fragen"), "dontAsk"],
  [t("Alles erlauben"), "bypassPermissions"],
] as const;

// Fusszeile der TUI, z. B. "⏵⏵ accept edits on (shift+tab to cycle)"; aeltere Versionen zeigen bei Manuell nur "? for shortcuts".
const FOOTER: [RegExp, string][] = [
  [/accept edits on/i, "acceptEdits"],
  [/plan mode on/i, "plan"],
  [/auto mode on/i, "auto"],
  [/don'?t ask (mode )?on/i, "dontAsk"],
  [/bypass permissions on/i, "bypassPermissions"],
  [/manual mode on/i, "default"],
];

/** Modus aus den untersten Bildschirmzeilen; ohne Fusszeile unbekannt (Dialog, Hilfe oder Verlauf offen). ❯ taugt nicht als Zeichen: so sehen auch Listen und alte Befehle aus. */
export function modeOf(lines: string[]): string | undefined {
  for (const l of lines) for (const [re, m] of FOOTER) if (re.test(l)) return m;
  return lines.some((l) => /^\s*\? for shortcuts/.test(l)) ? "default" : undefined;
}

// Rechts ueber der Eingabe, z. B. "◐ medium · /effort"; steht nur zeitweise da.
const EFFORT = /\b(low|medium|high|xhigh|max)\s*·\s*\/effort\b/;

/** Denk-Stufe aus der Fusszeile, sonst undefined (Hinweis gerade nicht sichtbar). */
export function effortOf(lines: string[]): string | undefined {
  for (const l of lines) {
    const m = EFFORT.exec(l);
    if (m) return m[1];
  }
}

export type TabState = "run" | "ask" | "done" | undefined;

/** Tab-Status aus dem Session-Panel der Mod; "done" bleibt, bis der Tab angesehen wurde (seen). */
export function tabState(prev: TabState, p: { busy?: boolean; waiting?: boolean } | null, seen: boolean): TabState {
  if (p?.waiting) return "ask";
  if (p?.busy) return "run";
  return !seen && (prev === "run" || prev === "done") ? "done" : undefined;
}

/** Banner im Tab-Kopf und Text der OS-Benachrichtigung, z. B. "atelier: Bash »npm i« wartet". */
export function bannerText(projekt: string, w: { tool: string; summary: string } | null | undefined): string {
  return t("{projekt}: {tool} wartet", { projekt, tool: `${w?.tool ?? "Claude"}${w?.summary ? ` »${w.summary}«` : ""}` });
}
