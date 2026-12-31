// LSP-Positionen (Zeile und Spalte ab 0, UTF-16) und WorkspaceEdits, reine Logik.
import type { Text } from "@codemirror/state";
import { t } from "./i18n.ts";

export type LspPos = { line: number; character: number };
export type LspRange = { start: LspPos; end: LspPos };
export type TextEdit = { range: LspRange; newText: string };
export type FileEdit = { uri: string; edits: TextEdit[] };
export type WorkspaceEdit = { changes?: Record<string, TextEdit[]>; documentChanges?: unknown[] } | null | undefined;

/** Position -> Offset; ausserhalb wird auf Zeilen-/Textende begrenzt. */
export function offsetAt(doc: Text, p: LspPos): number {
  if (p.line >= doc.lines) return doc.length;
  const l = doc.line(p.line + 1);
  return Math.min(l.to, l.from + p.character);
}

/** Ueberlappen sich zwei Aenderungen? Einfuegen an der Grenze eines Bereichs zaehlt nicht. */
export const overlap = (list: { from: number; to: number }[]): boolean => list.some((a, i) => list.slice(i + 1).some((b) => a.from < b.to && b.from < a.to));

/** WorkspaceEdit je Datei; Datei-Operationen (anlegen/umbenennen/loeschen) werfen. */
export function editsOf(r: WorkspaceEdit): FileEdit[] {
  if (!r) return [];
  if (r.documentChanges) {
    return r.documentChanges.map((c) => {
      const d = c as { kind?: string; textDocument?: { uri: string }; edits?: TextEdit[] };
      if (d.kind || !d.textDocument || !d.edits) throw new Error(t("Dateioperationen (anlegen, umbenennen, löschen) werden nicht unterstützt"));
      return { uri: d.textDocument.uri, edits: d.edits };
    });
  }
  return Object.entries(r.changes ?? {}).map(([uri, edits]) => ({ uri, edits }));
}
