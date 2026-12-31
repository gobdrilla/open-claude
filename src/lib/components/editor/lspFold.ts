// Folding ranges from the language server (textDocument/foldingRange): #region blocks, comment and using/import groups,
// languages with a thin grammar. How they rank against the grammar: folds.ts.
import { LSPPlugin, type LSPClientExtension } from "@codemirror/lsp-client";
import { folding } from "./folds.ts";

type Raw = { startLine: number; endLine: number };

export const lspFolding: LSPClientExtension = {
  clientCapabilities: { textDocument: { foldingRange: { lineFoldingOnly: true } } },
  editorExtension: folding(async (view) => {
    const lsp = LSPPlugin.get(view);
    if (!lsp) return;
    await lsp.client.initializing;
    if (!lsp.client.serverCapabilities?.foldingRangeProvider) return;
    lsp.client.sync();
    const doc = lsp.syncedDoc;
    const res = await lsp.client.request<unknown, Raw[] | null>("textDocument/foldingRange", { textDocument: { uri: lsp.uri } }).catch(() => undefined);
    // Typed since: the next round answers. Error: keep the old ranges.
    if (doc !== lsp.syncedDoc || res === undefined) return;
    return { doc, ranges: (res ?? []).map((r) => ({ startLine: r.startLine + 1, endLine: r.endLine + 1 })) };
  }),
};
