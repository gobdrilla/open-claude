// Vervollstaendigung: die Quelle von lsp-client, dazu completionItem/resolve, das sie nicht kennt. Darueber liefern die meisten
// Server Doku und die Zusatz-Aenderungen eines Vorschlags, z. B. den Import (rust-analyzer schlaegt ohne resolve gar keine vor).
import type { Completion, CompletionSource } from "@codemirror/autocomplete";
import { autocompletion, EditorState, EditorView, insertCompletionText, LSPClient, LSPPlugin, serverCompletionSource, type LSPClientExtension, type Text } from "./cm.ts";
import { ctx } from "./host.ts";
import { offsetAt, type TextEdit } from "./position.ts";
import { uriPath } from "./uri.ts";
import type { StoreWorkspace } from "./workspace.ts";

type Item = { label: string; insertTextFormat?: number; detail?: string; documentation?: string | { kind: "markdown" | "plaintext"; value: string }; additionalTextEdits?: TextEdit[] };

/** Merkt sich die rohen Vorschlaege der letzten Anfrage: die Quelle von lsp-client gibt nur fertige Optionen heraus. */
export class Client extends LSPClient {
  items?: Promise<Item[]>;

  request<Params, Result>(method: string, params: Params): Promise<Result> {
    const answer = super.request<Params, Result>(method, params);
    if (method === "textDocument/completion")
      this.items = answer.then(
        (r) => {
          if (Array.isArray(r)) return r;
          const { items = [], itemDefaults } = (r ?? {}) as { items?: Item[]; itemDefaults?: Pick<Item, "insertTextFormat"> };
          return items.map((i) => ({ insertTextFormat: itemDefaults?.insertTextFormat, ...i }));
        },
        () => [],
      );
    return answer;
  }
}

const source: CompletionSource = async (cx) => {
  const plugin = cx.view && LSPPlugin.get(cx.view);
  if (!plugin) return null;
  const client = plugin.client as Client;
  client.items = undefined;
  // Fragt noch vor dem ersten await an: items gehoert zu diesem Aufruf.
  const pending = serverCompletionSource(cx);
  const { items } = client;
  const result = await pending;
  if (!result || !items) return result;
  const raw = await items;
  // Dieselbe Reihenfolge: lsp-client macht aus jedem Vorschlag eine Option.
  return { ...result, options: result.options.map((o, i) => (raw[i] ? resolving(o, raw[i], plugin, cx.state.doc) : o)) };
};

/** asked: Text, auf den sich die Positionen des Servers beziehen. */
function resolving(option: Completion, item: Item, plugin: LSPPlugin, asked: Text): Completion {
  const inline = !!item.additionalTextEdits?.length;
  const resolvable = !!plugin.client.serverCapabilities?.completionProvider?.resolveProvider;
  // Mit dem Vorschlag selbst geliefert: das kann lsp-client, ausser bei Snippets (2), dort liesse es sie weg.
  if (inline ? item.insertTextFormat !== 2 : !resolvable) return option;
  let job: Promise<Item> | undefined;
  let known: Item | undefined;
  const resolve = () =>
    (job ??= (resolvable ? plugin.client.request<Item, Item | null>("completionItem/resolve", item) : Promise.resolve(null)).then(
      (r) => (known = { ...item, ...r }),
      () => (known = item),
    ));
  const { apply } = option;
  return {
    ...option,
    info:
      option.info ??
      (async () => {
        const { detail, documentation } = await resolve();
        const html = (detail && detail !== item.detail ? `<pre>${plugin.docToHTML(detail)}</pre>` : "") + (documentation ? plugin.docToHTML(documentation) : "");
        if (!html) return null;
        const dom = document.createElement("div");
        dom.className = "cm-lsp-documentation cm-lsp-completion-documentation";
        dom.innerHTML = html;
        return dom;
      }),
    apply(view, c, from, to) {
      // Seit der Anfrage wurde nur am Vorschlag selbst weitergetippt.
      const grown = view.state.doc.length - asked.length;
      const at = (p: TextEdit["range"]["start"]) => ((o) => (o <= from ? o : o + grown))(offsetAt(asked, p));
      const edits = (r: Item) => (r.additionalTextEdits ?? []).map((e) => ({ from: at(e.range.start), to: at(e.range.end), insert: e.newText }));
      if (known && typeof apply !== "function") return view.dispatch(insertCompletionText(view.state, apply ?? c.label, from, to), { changes: edits(known) });
      // Vor dem Einfuegen fragen: danach kennt der Server neueren Text, und rust-analyzer liefert zu alten Vorschlaegen nichts mehr.
      const answer = resolve();
      if (typeof apply === "function") apply(view, c, from, to);
      else view.dispatch(insertCompletionText(view.state, apply ?? c.label, from, to));
      const after = view.state.doc;
      const inserted = after.length - asked.length - grown;
      // Noch nicht da: nachreichen, wo die Stelle dann steht.
      plugin.client.sync();
      void plugin.client.withMapping(async (m) => {
        const move = (p: number) => (p <= from ? p : p + inserted);
        const changes = edits(await answer).map((e) => ({ ...e, from: move(e.from), to: move(e.to) }));
        if (!changes.length) return;
        const ws = plugin.client.workspace as StoreWorkspace;
        // Nicht LSPPlugin.get(view): das findet das Plugin auch noch an einer abgebauten View.
        if (ws.getFile(plugin.uri)?.view === view)
          return view.dispatch({ changes: changes.map((e) => ({ ...e, from: m.mapPos(plugin.uri, e.from), to: m.mapPos(plugin.uri, e.to) })), userEvent: "input.complete" });
        // Inzwischen anderer Tab: ueber das Dokument, solange sein Text noch derselbe ist.
        const doc = ctx.editor.documents().find((d) => d.project === ws.project && d.path === uriPath(ws.project, plugin.uri));
        if (doc?.text() === after.toString()) await ctx.editor.edit(doc.path, changes, { project: ws.project });
      });
    },
  };
}

// Der Editor schneidet Tooltips an ihrer Rundung ab; die Doku haengt aussen an der Liste und bliebe so unsichtbar.
const theme = EditorView.theme({
  ".cm-tooltip.cm-tooltip-autocomplete": { overflow: "visible" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { borderRadius: "7px" },
  ".cm-tooltip.cm-completionInfo": { maxHeight: "12rem", overflowY: "auto" },
  ".cm-completionInfo > .cm-lsp-documentation": { padding: "0", whiteSpace: "normal" },
  ".cm-completionInfo pre": { whiteSpace: "pre-wrap" },
});

const data = [{ autocomplete: source }];
export const completion: LSPClientExtension = {
  // Ohne "detail": das liessen Server sonst weg, und die Typen in der Liste fehlten.
  clientCapabilities: { textDocument: { completion: { completionItem: { resolveSupport: { properties: ["documentation", "additionalTextEdits"] } } } } },
  editorExtension: [theme, autocompletion(), EditorState.languageData.of(() => data)],
};
