// Was die projektweite Pruefung oeffnet und startet, reine Logik.
import { isForeign, serverFor } from "./servers.ts";

/** Server, denen fuer projektweite Probleme alle Dateien geoeffnet werden (sie melden nur geoeffnete). */
const OPEN_ALL = new Set(["typescript", "svelte", "python", "csharp"]);
/** Server, die ohnehin den ganzen Workspace pruefen (cargo check, go packages): nur starten. */
const WHOLE = new Set(["rust", "go"]);
/** ponytail: hoechstens so viele Dateien im Hintergrund oeffnen; darueber wird es fuer tsserver & Co. zaeh. */
export const SCAN_MAX = 2000;

/** Was "ganzes Projekt pruefen" braucht: zu oeffnende Dateien (gedeckelt), nur zu startende Server, ob gekappt. */
export function projectScan(files: string[], max = SCAN_MAX): { open: string[]; start: string[]; capped: number } {
  // Server einer Erweiterung: was sie koennen, weiss niemand, also alle ihre Dateien oeffnen.
  const all = files.filter((f) => {
    const s = serverFor(f)?.server ?? "";
    return OPEN_ALL.has(s) || isForeign(s);
  });
  const start = [...new Set(files.map((f) => serverFor(f)?.server ?? "").filter((s) => WHOLE.has(s)))];
  return { open: all.slice(0, max), start, capped: Math.max(0, all.length - max) };
}
