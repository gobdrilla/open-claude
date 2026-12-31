// Befunde der Server (publishDiagnostics) an die App: Unterstreichung, Probleme-Panel und Claudes getDiagnostics.
import type { Diagnostic } from "../../lib/plugins/atelier-editor";
import { LSPPlugin, Text, type ChangeDesc } from "./cm.ts";
import { ctx } from "./host.ts";
import { offsetAt, type LspPos, type LspRange } from "./position.ts";
import { uriPath } from "./uri.ts";
import type { StoreWorkspace } from "./workspace.ts";

type LspDiag = { range: LspRange; severity?: number; message: string; source?: string; code?: string | number };
export type Published = { uri: string; version?: number | null; diagnostics: LspDiag[] };
/** moved: seit der Meldung im Editor getippt; items beziehen sich auf den Text davor. */
/** raw: wie vom Server, daraus bauen Server ihre Quick-Fixes. */
type Shown = { server: string; raw: LspDiag[]; items: Diagnostic[]; moved?: { doc: Text; changes: ChangeDesc } };

/** Je Datei ("<projekt>\n<pfad>"), was gerade gemeldet ist. */
const shown = new Map<string, Shown>();
const k = (project: string, path: string) => `${project}\n${path}`;
const SEV = ["error", "error", "warning", "info", "hint"] as const;

export function publish(server: string, ws: StoreWorkspace, p: Published) {
  const { project } = ws;
  const path = uriPath(project, p.uri);
  if (path === null) return;
  const f = ws.byPath(path);
  // Zu einem aelteren Stand als dem gesendeten: gleich kommt ein neuerer.
  if (p.version != null && f && p.version !== f.version) return;
  if (!p.diagnostics.length) return unpublish(project, path);
  const plugin = f?.view && !f.stale ? LSPPlugin.get(f.view) : null;
  // Positionen beziehen sich auf den zuletzt gesendeten Stand, getippt wurde evtl. schon weiter.
  const at = (pos: LspPos) => {
    if (!plugin || plugin.unsyncedChanges.empty) return { line: pos.line + 1, col: pos.character + 1 };
    return lineCol(plugin.view.state.doc, plugin.unsyncedChanges.mapPos(offsetAt(plugin.syncedDoc, pos)));
  };
  const command = ws.client.serverCapabilities?.codeActionProvider ? "fix" : undefined;
  const items = p.diagnostics.map((d): Diagnostic => {
    const end = at(d.range.end);
    // Leere Quelle statt keiner: sonst stuende die ID der Erweiterung daran.
    return { ...at(d.range.start), endLine: end.line, endCol: end.col, severity: SEV[d.severity ?? 1] ?? "error", message: d.message, source: d.source ?? "", code: d.code, command };
  });
  shown.set(k(project, path), { server, raw: p.diagnostics, items });
  ctx.editor.setDiagnostics(path, items, { project });
}

const lineCol = (doc: Text, pos: number) => {
  const l = doc.lineAt(pos);
  return { line: l.number, col: pos - l.from + 1 };
};

/** Befunde der Datei weg (Tab zu, umbenannt, geloescht oder nichts mehr zu melden). */
export function unpublish(project: string, path: string) {
  if (shown.delete(k(project, path))) ctx.editor.setDiagnostics(path, [], { project });
}

/** Alle Befunde eines Servers weg. gone: das Projekt ist zu, dann hat die App sie schon verworfen. */
export function unpublishServer(project: string, server: string, gone: boolean) {
  for (const [key, s] of [...shown]) {
    if (s.server !== server || !key.startsWith(k(project, ""))) continue;
    if (gone) shown.delete(key);
    else unpublish(project, key.slice(project.length + 1));
  }
}

/** Im sichtbaren Editor getippt: die App verschiebt die Marken dort selbst, hier nur mitschreiben. */
export function moved(project: string, path: string, before: Text, changes: ChangeDesc) {
  const s = shown.get(k(project, path));
  if (s) s.moved = s.moved ? { doc: s.moved.doc, changes: s.moved.changes.composeDesc(changes) } : { doc: before, changes };
}

/** Der Editor wird abgebaut: der naechste zeichnet nach den gemeldeten Positionen, also die verschobenen melden. */
export function settle(project: string, path: string, doc: Text) {
  const s = shown.get(k(project, path));
  if (!s?.moved) return;
  const { doc: old, changes } = s.moved;
  const at = (line: number, col: number) => lineCol(doc, changes.mapPos(offsetAt(old, { line: line - 1, character: col - 1 })));
  s.items = s.items.map((d) => {
    const end = at(d.endLine!, d.endCol!);
    return { ...d, ...at(d.line, d.col), endLine: end.line, endCol: end.col };
  });
  s.moved = undefined;
  ctx.editor.setDiagnostics(path, s.items, { project });
}

export const clearDiagnostics = () => shown.clear();

/** Gemeldete Befunde, die die Zeilen von range beruehren. */
export const diagnosticsAt = (project: string, path: string, { start, end }: LspRange) =>
  (shown.get(k(project, path))?.raw ?? []).filter((d) => d.range.start.line <= end.line && d.range.end.line >= start.line);
