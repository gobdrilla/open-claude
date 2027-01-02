// Bindet die Editoren an die Server. Je Dokument eine Extension: ein Waechter, der den Server startet, sobald ein Editor die Datei
// zeigt, die Leiste und, solange der Server laeuft, die Anbindung des Clients. Aendert sich der Stand eines Servers, stellt refresh()
// sie neu zusammen, auch in den Zustaenden nicht sichtbarer Tabs; Cursor, Undo-Verlauf und Faltungen gehoeren nicht dazu und bleiben.
import type { Doc, ExtensionHandle } from "../../lib/plugins/atelier-editor";
import { fixAtCursor } from "./actions.ts";
import { formatOnSave } from "./format.ts";
import { bar } from "./bar.ts";
import * as client from "./client.ts";
import { ViewPlugin, type EditorView, type Extension, type LSPClient, type ViewUpdate } from "./cm.ts";
import { clearDiagnostics, moved, settle, unpublish, unpublishServer } from "./diagnostics.ts";
import { expandSelection } from "./expandSel.ts";
import { ctx } from "./host.ts";
import { foldingOf } from "./lspFold.ts";
import { clearScan, keepScanned, startScan } from "./scan.ts";
import { serverFor, setForeign } from "./servers.ts";
import { startSymbols } from "./symbols.ts";
import { startTool } from "./tool.ts";
import { fileUri } from "./uri.ts";
import type { StoreWorkspace } from "./workspace.ts";

type Slot = { server: string; languageId: string; watcher: Extension; client?: LSPClient; lsp: Extension };
type Entry = { key: string; slot: Slot | null };
/** slot null: kein Server fuer die Datei. Immer dieselben Extensions, solange der Client derselbe ist: eine neue verloere Ungesendetes. */
let slots = new WeakMap<Doc, Entry>();
let handle: ExtensionHandle;

/** Wie der Editor-Kern (huge in editor.logic.ts): ueber 1 MB oder eine Zeile ab 10 000 Zeichen bleibt ohne Server. */
const huge = (text: string) => text.length > 1_000_000 || text.split("\n").some((l) => l.length >= 10_000);

// Der Server startet erst aus dem Konstruktor, also mit einem sichtbaren Editor: extensionFor laeuft auch fuer gespeicherte
// Zustaende, sonst fragten beim App-Start mehrere Projekte auf einmal nach der Freigabe.
const watcher = ({ project, path }: Doc) =>
  ViewPlugin.fromClass(
    class {
      constructor(readonly view: EditorView) {
        void client.request(project, path);
      }
      update(u: ViewUpdate) {
        if (u.docChanged) moved(project, path, u.startState.doc, u.changes.desc);
      }
      destroy() {
        // Mit dem Projekt geschlossen: seine Befunde sind schon verworfen.
        if (client.isOpen(project)) settle(project, path, this.view.state.doc);
      }
    },
  );

function extensionFor(doc: Doc): Extension | null {
  const { project, path } = doc;
  const sv = serverFor(path);
  const key = sv ? `${sv.server}\n${sv.languageId}` : "";
  let at = slots.get(doc);
  // Anderer Server (seine Erweiterung kam, ging oder wurde geaendert): neu, der Waechter startet ihn dann.
  if (at?.key !== key) slots.set(doc, (at = { key, slot: sv && !huge(doc.text()) ? { ...sv, watcher: watcher(doc), lsp: [] } : null }));
  const s = at.slot;
  if (!s) return null;
  const c = client.clientOf(project, s.server);
  if (c !== s.client) {
    s.client = c;
    s.lsp = c?.plugin(fileUri(project, path), s.languageId) ?? [];
  }
  return [s.watcher, bar(project, s.server, () => handle.refresh()), s.lsp];
}

/** Workspace, in dem das Dokument beim Server offen ist. */
function openAt({ project, path }: Doc) {
  const sv = serverFor(path);
  const ws = sv && (client.clientOf(project, sv.server)?.workspace as StoreWorkspace | undefined);
  const file = ws?.byPath(path);
  return ws && file ? { ws, file } : null;
}

/**
 * Gespeichert oder von der Platte nachgeladen (z. B. nach einem Edit von Claude): Stand senden, didSave.
 * Einen Takt spaeter: der Editor spielt nachgeladenen Text erst nach dem Ereignis ein, vorher kennt das Plugin die Aenderung nicht.
 */
const onDisk = (doc: Doc) =>
  setTimeout(() => {
    const at = openAt(doc);
    if (!at) return;
    if (!at.file.view) at.ws.setText(at.file, doc.text());
    at.ws.client.sync();
    at.ws.client.notification("textDocument/didSave", { textDocument: { uri: at.file.uri } });
  });

export function start() {
  clear();
  const c = ctx;
  const servers = () => setForeign(c.process.servers(), (path) => c.editor.languageId(path));
  servers();
  client.start();
  handle = ctx.cm.registerExtension(extensionFor);
  // Ohne Server: Auswahl erweitern (Grammatik-Schritte) und Faltung ueber den Server, je Dokument.
  ctx.cm.registerExtension(expandSelection);
  const folds = ctx.cm.registerFolding(foldingOf);
  client.onState((project, server, state) => {
    if (state?.phase !== "running") unpublishServer(project, server, !client.isOpen(project));
    handle.refresh();
    // Die Faltung fragte beim Oeffnen schon, als der Server noch nicht lief: sonst kaeme sie erst nach dem ersten Tippen.
    if (state?.phase === "running") folds.refresh();
  });
  c.process.onDidChangeServers(() => {
    servers();
    client.prune();
    handle.refresh();
    recheck();
  });
  ctx.editor.onDidSave(onDisk);
  ctx.editor.onDidChange(({ doc }) => {
    // Beim Tippen ist dirty immer schon gesetzt: ohne kommt der Text von der Platte.
    if (!doc.dirty) return void onDisk(doc);
    const at = openAt(doc);
    // Mit Editor sammelt dessen LSPPlugin die Aenderungen.
    if (at && !at.file.view) at.ws.setText(at.file, doc.text());
  });
  // Tab zu, Datei umbenannt oder geloescht. Dateien der projektweiten Pruefung bleiben beim Server offen.
  ctx.editor.onDidClose((doc) => {
    if (keepScanned(doc.project, doc.path)) return;
    openAt(doc)?.ws.close(doc.path);
    unpublish(doc.project, doc.path);
  });
  // Knopf am Befund, Formatieren beim Speichern.
  ctx.commands.register("fix", fixAtCursor);
  ctx.editor.onWillSave(formatOnSave);
  startSymbols();
  const recheck = startScan();
  startTool();
}

/** Erweiterung aus. Vor den Disposables: der Abbau der Editoren danach meldet so nichts mehr. */
export function clear() {
  clearScan();
  client.clear();
  clearDiagnostics();
  slots = new WeakMap();
  setForeign([], () => "");
}
