// WorkspaceEdits eines Servers anwenden: heute auf seine Bitte (workspace/applyEdit), mit 6.7 auch fuer Umbenennen und Quick-Fixes.
import { ChangeSet, LSPPlugin, Text, type EditorView, type LSPClient } from "./cm.ts";
import { ctx } from "./host.ts";
import { t } from "./i18n.ts";
import { editsOf, offsetAt, overlap, type FileEdit, type LspPos, type TextEdit, type WorkspaceEdit } from "./position.ts";
import { uriPath } from "./uri.ts";
import type { File, StoreWorkspace } from "./workspace.ts";

/** Position des Servers in einer offenen Datei -> Stelle im heutigen Text. */
type At = (f: File, p: LspPos) => number;

/** Wie client.withMapping; mapPosition dort begrenzt aber nicht, Positionen hinter Zeilen- oder Textende (erlaubt) wuerfen oder trafen falsch. */
export const withPositions = <R>(client: LSPClient, f: (at: At) => Promise<R>): Promise<R> =>
  client.withMapping(async (m) => {
    const docs = new Map(client.workspace.files.map((x) => [x.uri, x.doc]));
    return f(({ uri, path }, p) => {
      const doc = docs.get(uri);
      if (!doc) throw failed(path);
      return m.mapPos(uri, offsetAt(doc, p));
    });
  });

/** Offene Dateien ueber den Editor (Undo, bleiben ungespeichert), alles andere direkt auf der Platte. Liefert die Zahl der Dateien. */
export async function applyWorkspaceEdit(ws: StoreWorkspace, all: FileEdit[], at: At): Promise<number> {
  const { project } = ws;
  // Erst pruefen und umrechnen, dann aendern: nie halb umbenennen, nie ausserhalb des Projekts schreiben.
  // Je Datei eine Liste: nennt der Server sie zweimal, beziehen sich beide auf denselben Text (wie in VS Code).
  const files = new Map<string, TextEdit[]>();
  for (const { uri, edits } of all.filter((e) => e.edits.length)) {
    const path = uriPath(project, uri);
    if (path === null) throw new Error(t("Datei außerhalb des Projekts: {uri}", { uri }));
    files.set(path, [...(files.get(path) ?? []), ...edits]);
  }
  const docOf = (path: string) => ctx.editor.documents().find((d) => d.project === project && d.path === path);
  const disk = new Map<string, string>();
  for (const path of files.keys()) if (!docOf(path)) disk.set(path, await ctx.fs.read(path, { project }));
  // Ab hier bis zu den offenen Dateien ohne Warten auf Rust: Tippen dazwischen verschoebe die Positionen.
  const items = [...files].map(([path, edits]) => {
    const f = ws.byPath(path);
    const doc = docOf(path);
    // Nicht beim Server geoeffnet: seine Positionen beziehen sich auf die Platte, nicht auf den Puffer.
    if (!f && doc?.dirty) throw new Error(t("Ungespeicherte Änderungen in {path}: erst speichern", { path }));
    const before = doc?.text() ?? disk.get(path);
    if (before === undefined) throw failed(path);
    const text = Text.of(before.split("\n"));
    // Ohne Editor wurde seit der Anfrage nicht getippt.
    const pos = (p: LspPos) => (f?.view && LSPPlugin.get(f.view) ? at(f, p) : offsetAt(text, p));
    const changes = edits.map((x) => ({ from: pos(x.range.start), to: pos(x.range.end), insert: x.newText }));
    if (overlap(changes)) throw failed(path);
    return { path, open: !!doc, text, changes };
  });
  const done: string[] = [];
  try {
    for (const { path, open, text, changes } of [...items.filter((i) => i.open), ...items.filter((i) => !i.open)]) {
      if (!open) await ctx.fs.write(path, ChangeSet.of(changes, text.length).apply(text).toString(), { project, expect: text.toString() });
      else if (!(await ctx.editor.edit(path, changes, { project }))) throw failed(path);
      done.push(path);
    }
  } catch (e) {
    throw done.length ? new Error(t("{reason} Schon geändert: {files}", { reason: message(e), files: done.join(", ") })) : e;
  }
  ws.client.sync();
  return items.length;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const failed = (path: string) => new Error(t("{path} ließ sich nicht ändern", { path }));

/** Auch wenn der Editor inzwischen weg ist (Tabwechsel, Absturz): ein halb angewendeter Edit darf nicht still bleiben. */
export function report(view: EditorView, plugin: LSPPlugin, title: string, e: unknown) {
  if (LSPPlugin.get(view) === plugin) plugin.reportError(title, e);
  else ctx.ui.notify(`${title}: ${(e as Error)?.message ?? e}`, "error");
}

/** Antwort auf workspace/applyEdit. */
export async function serverEdit(client: LSPClient, edit: WorkspaceEdit): Promise<{ applied: boolean; failureReason?: string }> {
  try {
    await withPositions(client, async (at) => applyWorkspaceEdit(client.workspace as StoreWorkspace, editsOf(edit), at));
    return { applied: true };
  } catch (e) {
    return { applied: false, failureReason: message(e) };
  }
}
