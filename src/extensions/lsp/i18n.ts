// Wie src/lib/i18n.ts: der deutsche Text ist der Schluessel, ohne Eintrag bleibt er deutsch.
import { en } from "./en.ts";
import { ctx } from "./host.ts";

export function t(de: string, vars: Record<string, string | number> = {}): string {
  const s = ctx.ui.locale === "en" ? (en[de] ?? de) : de;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}
