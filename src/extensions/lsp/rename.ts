// Umbenennen ueber Dateien (F2), mit Vorschau, sobald mehr als eine Datei betroffen ist. Registered in features.ts.
import { keymap, LSPPlugin, showDialog, ViewPlugin, type Command, type EditorView, type LSPClientExtension } from "./cm.ts";
import { applyWorkspaceEdit, report, withPositions } from "./edits.ts";
import { ctx } from "./host.ts";
import { t } from "./i18n.ts";
import { editsOf, offsetAt, type FileEdit, type LspPos, type LspRange, type WorkspaceEdit } from "./position.ts";
import { uriPath } from "./uri.ts";
import type { StoreWorkspace } from "./workspace.ts";

type PrepareRename = LspRange | { range: LspRange; placeholder: string } | { defaultBehavior: boolean } | null;

type Close = ReturnType<typeof showDialog>["close"];
/** Eingaben abgebauter Editoren: nach einem Tabwechsel stehen sie noch im Zustand, antworten aber niemandem mehr. */
const orphaned = new Set<Close>();

/** Die Eingabe haengt nicht an der Anbindung: sie geht mit ihr (Absturz, Neustart, Erweiterung aus, Tabwechsel). */
const closer = ViewPlugin.fromClass(
  class {
    close?: Close;
    constructor(readonly view: EditorView) {
      if (orphaned.size) queueMicrotask(() => view.dom.isConnected && view.dispatch({ effects: [...orphaned] }));
    }
    destroy() {
      const { view, close } = this;
      if (!close) return;
      orphaned.add(close);
      queueMicrotask(() => view.dom.isConnected && view.dispatch({ effects: close }));
    }
  },
);

/** Vorschau: eine Zeile je Datei (Pfad, Anzahl, Zeilen), nach Pfad sortiert; Dateien ausserhalb zeigen ihre URI. */
export function renameSummary(project: string, all: FileEdit[]): { files: { name: string; detail: string }[]; count: number } {
  const files = all
    .filter((e) => e.edits.length)
    .map((e) => {
      const lines = [...new Set(e.edits.map((x) => x.range.start.line + 1))].sort((a, b) => a - b);
      const n = e.edits.length;
      const shown = lines.slice(0, 8).join(", ") + (lines.length > 8 ? ", …" : "");
      return { name: uriPath(project, e.uri) ?? e.uri, detail: n === 1 ? t("1 Stelle · Zeile {lines}", { lines: shown }) : t("{n} Stellen · Zeile {lines}", { n, lines: shown }) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { files, count: all.reduce((n, e) => n + e.edits.length, 0) };
}

/** Stand der betroffenen Dateien: offene aus dem Editor, andere von der Platte. */
async function texts(project: string, edits: FileEdit[]): Promise<string> {
  const docs = ctx.editor.documents().filter((d) => d.project === project);
  const all = edits.map(async ({ uri }) => {
    const path = uriPath(project, uri);
    return path === null ? null : (docs.find((d) => d.path === path)?.text() ?? (await ctx.fs.read(path, { project }).catch(() => null)));
  });
  return JSON.stringify(await Promise.all(all));
}

export const renameCmd: Command = (view) => {
  const plugin = LSPPlugin.get(view);
  const word = view.state.wordAt(view.state.selection.main.head);
  const caps = plugin?.client.serverCapabilities;
  if (!plugin || !word || (caps && !caps.renameProvider)) return false;
  void rename(view, plugin, word).catch((e) => report(view, plugin, t("Umbenennen fehlgeschlagen"), e));
  return true;
};

/** Cursor auf pos und die Eingabe oeffnen; nur, wenn die Datei in einem sichtbaren Editor steht. */
export function renameAt(view: EditorView | null | undefined, pos: LspPos) {
  if (!view || !LSPPlugin.get(view)) return;
  view.dispatch({ selection: { anchor: offsetAt(view.state.doc, pos) }, scrollIntoView: true });
  view.focus();
  renameCmd(view);
}

async function rename(view: EditorView, plugin: LSPPlugin, word: { from: number; to: number }) {
  const ws = plugin.client.workspace as StoreWorkspace;
  let from = word.from;
  let value = view.state.sliceDoc(word.from, word.to);
  // Ask first where the server supports it: keywords, literals and library symbols get a message, not a dialog.
  const prov = plugin.client.serverCapabilities?.renameProvider;
  if (typeof prov === "object" && prov.prepareProvider) {
    plugin.client.sync();
    const doc = plugin.syncedDoc;
    // Lehnt der Server ab (Bibliothek, Literal), wirft er: seine Meldung statt der Eingabe.
    const r = await plugin.client.request<unknown, PrepareRename>("textDocument/prepareRename", { position: plugin.toPosition(word.from, doc), textDocument: { uri: plugin.uri } });
    if (LSPPlugin.get(view) !== plugin) return;
    if (r === null) return void showDialog(view, { label: t("Hier lässt sich nichts umbenennen"), top: true });
    const range = r && ("range" in r ? r.range : "start" in r ? r : null);
    if (range && doc === plugin.syncedDoc) {
      from = plugin.unsyncedChanges.mapPos(offsetAt(doc, range.start));
      value = r && "placeholder" in r ? r.placeholder : view.state.sliceDoc(from, plugin.unsyncedChanges.mapPos(offsetAt(doc, range.end)));
    }
  }
  const asked = view.state.doc;
  const { close, result } = showDialog(view, {
    label: t("Neuer Name"),
    input: { name: "name", value },
    focus: true,
    submitLabel: t("Umbenennen"),
    class: "cm-lsp-rename-panel",
  });
  const open = view.plugin(closer);
  if (open) open.close = close;
  const form = await result;
  if (open) open.close = undefined;
  view.dispatch({ effects: close });
  const name = (form?.elements.namedItem("name") as HTMLInputElement | null)?.value;
  if (!name || name === value || LSPPlugin.get(view) !== plugin) return;
  // Waehrend der Eingabe geaendert (z. B. von Claude): from zeigte auf eine andere Stelle.
  if (view.state.doc !== asked) throw new Error(t("Dateien wurden inzwischen geändert: bitte erneut umbenennen"));
  await ws.fromDisk();
  if (view.state.doc !== asked || LSPPlugin.get(view) !== plugin) throw new Error(t("Dateien wurden inzwischen geändert: bitte erneut umbenennen"));
  plugin.client.sync();
  // Mapping ab hier: Syncs bis zur Antwort (autoSync, Speichern) und waehrend der Vorschau verschieben sonst die Positionen.
  const n = await withPositions(plugin.client, async (at) => {
    const res = await plugin.client.request<unknown, WorkspaceEdit>("textDocument/rename", {
      newName: name,
      position: plugin.toPosition(from),
      textDocument: { uri: plugin.uri },
    });
    const edits = editsOf(res);
    const sum = renameSummary(ws.project, edits);
    // Other files change too: show where before touching them, as Rider's rename preview.
    if (sum.files.length > 1) {
      const before = await texts(ws.project, edits);
      const ok = await ctx.ui.confirm(t("{count} Stellen in {files} Dateien werden geändert.", { count: sum.count, files: sum.files.length }), {
        ok: t("Umbenennen"),
        title: t("„{from}“ in „{to}“ umbenennen?", { from: value, to: name }),
        items: sum.files,
      });
      if (!ok) return -1;
      // Absturz oder Neustart waehrend der Vorschau: ohne die Anbindung verschoebe nichts die Positionen seit der Anfrage.
      if (!plugin.client.serverCapabilities) throw new Error(t("Der Language-Server wurde beendet: bitte erneut umbenennen"));
      // Nur offene Dateien beim Server folgen den Aenderungen: alle anderen traefen sonst falsche Stellen.
      if ((await texts(ws.project, edits)) !== before) throw new Error(t("Dateien wurden inzwischen geändert: bitte erneut umbenennen"));
    }
    return applyWorkspaceEdit(ws, edits, at);
  });
  if (n === 0) showDialog(view, { label: t("Nichts zum Umbenennen gefunden"), top: true });
  else if (n > 0) showDialog(view, { label: n === 1 ? t("In 1 Datei umbenannt") : t("In {n} Dateien umbenannt", { n }), top: true });
  view.focus();
}

export const renaming: LSPClientExtension = {
  // Ohne die Zusage bietet z. B. der TypeScript-Server prepareRename nicht an.
  clientCapabilities: { textDocument: { rename: { prepareSupport: true } } },
  editorExtension: [closer, keymap.of([{ key: "F2", run: renameCmd, preventDefault: true }])],
};
