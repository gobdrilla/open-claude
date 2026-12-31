// Folding ranges from the language server (textDocument/foldingRange), registered with ctx.cm.registerFolding (attach.ts):
// the host ranks them against the grammar. The answer is for the copy of the document the server has.
import type { Doc } from "../../lib/plugins/atelier-editor";
import { clientOf } from "./client.ts";
import { serverFor } from "./servers.ts";
import type { StoreWorkspace } from "./workspace.ts";

type Raw = { startLine: number; endLine: number };

export async function foldingOf(doc: Doc): Promise<{ startLine: number; endLine: number }[] | null> {
  const sv = serverFor(doc.path);
  const c = sv && clientOf(doc.project, sv.server);
  if (!c?.serverCapabilities?.foldingRangeProvider) return null;
  c.sync();
  const f = (c.workspace as StoreWorkspace).byPath(doc.path);
  if (!f) return null;
  const synced = f.doc;
  const res = await c.request<unknown, Raw[] | null>("textDocument/foldingRange", { textDocument: { uri: f.uri } }).catch(() => undefined);
  // Typed since: the lines would be off, the next round answers. Error: null keeps the old ranges.
  if (res === undefined || f.doc !== synced) return null;
  return (res ?? []).map((r) => ({ startLine: r.startLine + 1, endLine: r.endLine + 1 }));
}
