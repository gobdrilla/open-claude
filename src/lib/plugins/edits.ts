// Reine Logik der Editor-API (Plugin-API v2): Edits pruefen/zusammenfuehren, Sprach-ID, Diagnosen mehrerer Quellen. Ohne Laufzeit-Importe.
import type { Diagnostic, TextChange } from "./atelier-editor";

/** Alle Aenderungen innerhalb des Textes der Laenge len? Sonst wirft CodeMirror beim Anwenden. */
export const validEdits = (len: number, list: readonly TextChange[]): boolean =>
  list.every((c) => {
    const to = c.to ?? c.from;
    return Number.isInteger(c.from) && Number.isInteger(to) && c.from >= 0 && c.from <= to && to <= len && typeof c.insert === "string";
  });

const end = (c: TextChange) => c.to ?? c.from;
/** Ueberlappen sich zwei Aenderungen? Einfuegen an der Grenze eines Bereichs zaehlt nicht, mitten darin schon. */
const clash = (a: TextChange, b: TextChange) => a.from < end(b) && b.from < end(a);
/** Zwischen verschiedenen Antworten zaehlt schon Beruehrung (z. B. Formatter ersetzt alles + anderes Plugin haengt "\n" an: sonst Leerzeile je Speichern). */
const touch = (a: TextChange, b: TextChange) => a.from <= end(b) && b.from <= end(a);
/** Liste ohne Ueberlappung in sich (Reihenfolge egal). */
const disjoint = (list: readonly TextChange[]) => list.every((a, i) => list.every((b, j) => i === j || !clash(a, b)));

/**
 * Antworten mehrerer onWillSave-Listener zu einer Liste: alle beziehen sich auf denselben Text, CodeMirror bildet sie gemeinsam ab.
 * Eine Liste faellt ganz weg (halb angewendet waere schlimmer als gar nicht), wenn sie ungueltig ist, sich selbst ueberlappt oder
 * einen Bereich trifft, den eine fruehere Antwort schon aendert (sonst stuende z. B. ein ersetztes Dokument doppelt da).
 */
export function mergeEdits(len: number, answers: readonly (TextChange[] | void | null | undefined)[]): TextChange[] {
  const taken: TextChange[] = [];
  for (const a of answers) {
    if (!Array.isArray(a) || !validEdits(len, a) || !disjoint(a) || a.some((c) => taken.some((t) => touch(c, t)))) continue;
    taken.push(...a);
  }
  return taken;
}

/** Kern-Sprach-IDs nach Endung (klein) bzw. ganzem Dateinamen; siehe LanguageDecl in atelier-editor.d.ts. */
const BY_EXT: Record<string, string> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "typescriptreact", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascriptreact",
  json: "json", jsonc: "jsonc", json5: "jsonc", html: "html", htm: "html", css: "css", scss: "scss", sass: "sass", less: "less", md: "markdown", markdown: "markdown",
  xml: "xml", yaml: "yaml", yml: "yaml", toml: "toml", py: "python", rs: "rust", go: "go", c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
  cs: "csharp", java: "java", php: "php", sql: "sql", swift: "swift", kt: "kotlin", kts: "kotlin", rb: "ruby", lua: "lua", sh: "shellscript", bash: "shellscript",
  zsh: "shellscript", ps1: "powershell", psm1: "powershell", diff: "diff", patch: "diff", ini: "ini", vue: "vue", svelte: "svelte", txt: "plaintext",
};
const BY_NAME: Record<string, string> = { dockerfile: "dockerfile" };

type Match = { extensions?: string[]; filenames?: string[] };
const fileOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** Endung mit Punkt, klein ("" ohne). */
export const extOf = (path: string) => {
  const f = fileOf(path);
  const i = f.lastIndexOf(".");
  return i > 0 ? f.slice(i).toLowerCase() : "";
};

/** Passt der Dateiname zu den Endungen/Dateinamen einer Deklaration (languages, viewers)? */
export const declMatches = (d: Match, path: string): boolean => !!d.filenames?.includes(fileOf(path)) || !!d.extensions?.some((x) => fileOf(path).toLowerCase().endsWith(x));

/**
 * Sprach-ID einer Datei: Sprachen von Erweiterungen mit Code gehen vor, dann die Kern-Tabelle, dann fallback (language-data),
 * dann rein deklarative (declared, wie ihre Grammatik nur Rueckfall), sonst plaintext.
 */
export function languageIdOf(path: string, contributed: readonly ({ id: string } & Match)[], fallback?: (file: string) => string | undefined, declared: readonly ({ id: string } & Match)[] = []): string {
  const own = contributed.find((d) => declMatches(d, path));
  if (own) return own.id;
  const f = fileOf(path);
  return BY_NAME[f.toLowerCase()] ?? BY_EXT[extOf(path).slice(1)] ?? fallback?.(f) ?? declared.find((d) => declMatches(d, path))?.id ?? "plaintext";
}

type Lsp = {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  severity?: number;
  message: string;
  source?: string;
  code?: string | number;
  /** Knopf am Befund; bleibt in der Seite. */
  fix?: { plugin: string; command: string };
};
const SEV = { error: 1, warning: 2, info: 3, hint: 4 } as const;
/** Ohne Ende: bis zum Zeilenende (LSP kuerzt zu grosse Spalten auf die Zeilenlaenge). */
const FAR = 1e9;

/** Diagnose eines Plugins (Zeile/Spalte ab 1) als LSP-Form (ab 0), wie Problems-Panel und getDiagnostics sie kennen. */
export const toLsp = (d: Diagnostic, plugin: string): Lsp => ({
  range: {
    start: { line: Math.max(0, d.line - 1), character: Math.max(0, d.col - 1) },
    end: d.endLine === undefined && d.endCol === undefined ? { line: Math.max(0, d.line - 1), character: FAR } : { line: Math.max(0, (d.endLine ?? d.line) - 1), character: d.endCol === undefined ? FAR : Math.max(0, d.endCol - 1) },
  },
  severity: SEV[d.severity] ?? 1,
  message: d.message,
  source: d.source ?? plugin,
  ...(d.code !== undefined && { code: d.code }),
  ...(d.command !== undefined && { fix: { plugin, command: d.command } }),
});

/** Befunde eines Projekts (Schluessel "<projekt>\n<pfad>") als Liste: Fehler zuerst, dann Pfad, dann Zeile. */
export function problems<D extends { range: { start: { line: number } }; severity?: number }>(diags: Record<string, { list: D[] }>, repo: string): { path: string; d: D }[] {
  const pre = `${repo}\n`;
  return Object.entries(diags)
    .filter(([key]) => key.startsWith(pre))
    // Without hints (severity 4, e.g. "declared but never read"), as in VS Code: the editor still greys them out.
    .flatMap(([key, e]) => e.list.filter((d) => (d.severity ?? 1) < 4).map((d) => ({ path: key.slice(pre.length), d })))
    .sort(
      (a, b) =>
        (a.d.severity ?? 1) - (b.d.severity ?? 1) ||
        a.path.localeCompare(b.path) ||
        a.d.range.start.line - b.d.range.start.line,
    );
}
