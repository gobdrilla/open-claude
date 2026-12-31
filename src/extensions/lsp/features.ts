// Was jeder angebundene Editor vom Server bekommt. Weitere Anzeige-Funktionen (6.6: Hinweise, Code Vision, Spruenge ...) und Befehle
// (6.7: Umbenennen, Quick-Fixes, Formatieren) kommen mit in diese Liste; ihre Client-Faehigkeiten als { clientCapabilities }.
import { actions } from "./actions.ts";
import { renaming } from "./rename.ts";
import { formatKeymap, hoverTooltip, keymap, LSPPlugin, serverDiagnostics, signatureHelp, type Extension, type LSPClientExtension } from "./cm.ts";
import { breadcrumbs } from "./breadcrumbs.ts";
import { codeLens } from "./codeLens.ts";
import { completion } from "./completion.ts";
import { docHighlight } from "./docHighlight.ts";
import { inlayHints } from "./inlay.ts";
import { linkedEditing } from "./linked.ts";
import { lspNav } from "./nav.ts";
import { peek } from "./peek.ts";
import { references } from "./refs.ts";
import type { LspPos, LspRange } from "./position.ts";
import { semanticTokens } from "./semantic.ts";

type Marked = string | { language: string; value: string };
type Hover = { contents: Marked | Marked[] | { kind: "markdown" | "plaintext"; value: string }; range?: LspRange };
const markdown = (m: Marked) => (typeof m === "string" ? m : "```" + m.language + "\n" + m.value + "\n```");

// hoverTooltips() of lsp-client anchors at the pointer when the server sends no range (csharp-ls): every move
// across the word then reopens the tooltip a bit further along. Fall back to the word under the pointer.
const hover = hoverTooltip(
  async (view, pos) => {
    const plugin = LSPPlugin.get(view);
    if (!plugin?.client.serverCapabilities?.hoverProvider) return null;
    plugin.client.sync();
    const res = await plugin.client.request<{ position: LspPos; textDocument: { uri: string } }, Hover | null>("textDocument/hover", {
      position: plugin.toPosition(pos),
      textDocument: { uri: plugin.uri },
    });
    if (!res?.contents || (Array.isArray(res.contents) && !res.contents.length)) return null;
    const word = view.state.wordAt(pos);
    const { contents: c, range } = res;
    const html = Array.isArray(c)
      ? c.map((m) => plugin.docToHTML(markdown(m), "markdown")).join("<br>")
      : typeof c === "string" || "language" in c
        ? plugin.docToHTML(markdown(c), "markdown")
        : plugin.docToHTML(c);
    return {
      pos: range ? plugin.fromPosition(range.start) : (word?.from ?? pos),
      end: range ? plugin.fromPosition(range.end) : (word?.to ?? pos),
      above: true,
      create() {
        const dom = document.createElement("div");
        dom.className = "cm-lsp-hover-tooltip cm-lsp-documentation";
        dom.innerHTML = html;
        return { dom };
      },
    };
  },
  { hideOn: (tr) => tr.docChanged },
);

export const features: readonly (Extension | LSPClientExtension)[] = [
  completion,
  hover,
  signatureHelp(),
  // Nur wegen des automatischen Syncs nach 500 ms; die Befunde meldet diagnostics.ts.
  serverDiagnostics(),
  // 6.6a: Anzeige. Faltung laeuft ueber ctx.cm.registerFolding (attach.ts), braucht hier nur die Faehigkeit.
  semanticTokens,
  docHighlight,
  linkedEditing,
  inlayHints,
  { clientCapabilities: { textDocument: { foldingRange: { lineFoldingOnly: true } } } },
  // Navigation (6.6b)
  lspNav,
  references,
  // typescript-language-server offers the call hierarchy only to a client that declares it.
  { clientCapabilities: { textDocument: { callHierarchy: {} } } },
  peek,
  codeLens,
  breadcrumbs,
  { clientCapabilities: { workspace: { applyEdit: true, workspaceEdit: { documentChanges: true } } } },
  // Aendern (6.7a)
  renaming,
  actions,
  keymap.of(formatKeymap),
];
