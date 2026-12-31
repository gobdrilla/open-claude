// Formatieren beim Speichern (Einstellung "format"), nur ueber einen schon laufenden Server.
// Shift+Alt+F steht in features.ts: client.ts laedt features.ts, ein Import dieser Datei waere dort ein Ringimport.
import type { Doc, TextChange } from "../../lib/plugins/atelier-editor";
import { clientOf } from "./client.ts";
import { getIndentUnit, indentUnit, LSPPlugin, type LSPClient } from "./cm.ts";
import { ctx } from "./host.ts";
import { offsetAt, type TextEdit } from "./position.ts";
import { serverFor } from "./servers.ts";
import type { StoreWorkspace } from "./workspace.ts";

export const formatting = (client: LSPClient, uri: string, options: { tabSize: number; insertSpaces: boolean }) =>
  client.request<unknown, TextEdit[] | null>("textDocument/formatting", { textDocument: { uri }, options });

/** Knapp unter der Frist von onWillSave: die App meldete ihren Ablauf sonst als Fehler in der Konsole. */
const WAIT_MS = 1900;

/** onWillSave: die Aenderungen des Formatierers, bei Fehler, Zeitablauf oder inzwischen Getipptem keine. */
export function formatOnSave({ project, path }: Doc): Promise<TextChange[] | void> | void {
  if (!ctx.settings.get("format")) return;
  const sv = serverFor(path);
  const view = sv && (clientOf(project, sv.server)?.workspace as StoreWorkspace | undefined)?.byPath(path)?.view;
  const plugin = view && LSPPlugin.get(view);
  if (!view || !plugin?.client.serverCapabilities?.documentFormattingProvider) return;
  plugin.client.sync();
  const asked = view.state.doc;
  const options = { tabSize: getIndentUnit(view.state), insertSpaces: !view.state.facet(indentUnit).includes("\t") };
  const edits = formatting(plugin.client, plugin.uri, options)
    .then((res) => {
      if (!view.state.doc.eq(asked)) return;
      return res?.map((e) => ({ from: offsetAt(asked, e.range.start), to: offsetAt(asked, e.range.end), insert: e.newText }));
    })
    .catch(() => {});
  return Promise.race([edits, new Promise<void>((done) => setTimeout(done, WAIT_MS))]);
}
