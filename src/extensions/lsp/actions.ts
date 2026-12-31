// Quick-Fixes (Alt+Enter wie Rider, Mod-. wie VS/VS Code) und der Knopf "Beheben …" am Befund. Registered in features.ts.
import { keymap, LSPPlugin, showDialog, ViewPlugin, type Command, type EditorView, type LSPClient, type LSPClientExtension, type ViewUpdate } from "./cm.ts";
import { diagnosticsAt } from "./diagnostics.ts";
import { applyWorkspaceEdit, report, withPositions } from "./edits.ts";
import { ctx } from "./host.ts";
import { t } from "./i18n.ts";
import { showPick } from "./nav.ts";
import { editsOf, type LspRange, type WorkspaceEdit } from "./position.ts";
import { uriPath } from "./uri.ts";
import type { StoreWorkspace } from "./workspace.ts";

export type Cmd = { title: string; command: string; arguments?: unknown[] };
export type Action = { title: string; isPreferred?: boolean; edit?: WorkspaceEdit; command?: Cmd; data?: unknown };

/** textDocument/codeAction; reine Befehle in dieselbe Form gebracht. */
export async function codeActions(client: LSPClient, uri: string, range: LspRange, diagnostics: unknown[]): Promise<Action[]> {
  const res = await client.request<unknown, (Action | Cmd)[] | null>("textDocument/codeAction", {
    textDocument: { uri },
    range,
    context: { diagnostics, triggerKind: 1 },
  });
  return (res ?? []).map((a): Action => (typeof a.command === "string" ? { title: a.title, command: a as Cmd } : (a as Action)));
}

export async function runAction(client: LSPClient, a: Action) {
  const caps = client.serverCapabilities?.codeActionProvider;
  if (!a.edit && !a.command && typeof caps === "object" && caps.resolveProvider) a = await client.request<Action, Action>("codeAction/resolve", a);
  const edit = a.edit;
  if (edit) await withPositions(client, (at) => applyWorkspaceEdit(client.workspace as StoreWorkspace, editsOf(edit), at));
  // Der Server schickt die Aenderungen dann per workspace/applyEdit (serverEdit).
  if (a.command) await client.request("workspace/executeCommand", { command: a.command.command, arguments: a.command.arguments });
}

export const actionsCmd: Command = (view) => {
  const plugin = LSPPlugin.get(view);
  if (!plugin?.client.serverCapabilities?.codeActionProvider) return false;
  const { from, to, head } = view.state.selection.main;
  const ws = plugin.client.workspace as StoreWorkspace;
  const path = uriPath(ws.project, plugin.uri);
  const gone = () => LSPPlugin.get(view) !== plugin;
  void (async () => {
    const asked = view.state.doc;
    await ws.fromDisk();
    if (gone() || view.state.doc !== asked) return;
    plugin.client.sync();
    // Fuer diesen Stand der Dateien ohne Editor gilt die Liste.
    const seen = ws.files.flatMap((f) => (f.view ? [] : [{ f, doc: f.doc }]));
    const range = { start: plugin.toPosition(from), end: plugin.toPosition(to) };
    // Befunde der betroffenen Zeilen: daraus bauen die Server ihre Quick-Fixes.
    const items = (await codeActions(plugin.client, plugin.uri, range, path === null ? [] : diagnosticsAt(ws.project, path, range))).sort(
      (a, b) => Number(!!b.isPreferred) - Number(!!a.isPreferred),
    );
    // Inzwischen weitergetippt oder Cursor bewegt: Menue gehoerte zur alten Stelle.
    if (gone() || view.state.doc !== asked || view.state.selection.main.head !== head) return;
    if (!items.length) return void showDialog(view, { label: t("Keine Quick-Fixes an dieser Stelle"), top: true });
    const run = async (a: Action) => {
      // Waehrend die Liste offen war, auf der Platte geaendert: ihre Positionen passen nicht mehr.
      await ws.fromDisk();
      if (seen.some(({ f, doc }) => f.doc !== doc)) throw new Error(t("Dateien wurden inzwischen geändert: bitte den Quick-Fix erneut aufrufen"));
      await runAction(plugin.client, a);
    };
    showPick(
      view,
      head,
      items.map((a) => ({ label: a.title, run: () => void run(a).catch((e) => report(view, plugin, t("Quick-Fix fehlgeschlagen"), e)) })),
    );
  })().catch((e) => !gone() && plugin.reportError(t("Quick-Fixes konnten nicht geladen werden"), e));
  return true;
};

/** Zuletzt benutzter Editor: der Befehl bekommt keine View. Der Knopf am Befund setzt davor deren Cursor. */
let last: EditorView | undefined;
const tracker = ViewPlugin.fromClass(
  class {
    constructor(readonly view: EditorView) {
      last = view;
    }
    update(u: ViewUpdate) {
      if (u.selectionSet || (u.focusChanged && u.view.hasFocus)) last = u.view;
    }
    destroy() {
      if (last === this.view) last = undefined;
    }
  },
);

/** Befehl "fix" (Knopf am Befund, Befehlspalette). */
export function fixAtCursor({ project }: { project?: string }) {
  const view = last;
  const plugin = view && LSPPlugin.get(view);
  if (!view || !plugin || (plugin.client.workspace as StoreWorkspace).project !== project)
    return ctx.ui.notify(t("Keine Quick-Fixes: hier ist keine Datei mit laufendem Language-Server offen."));
  view.focus();
  if (!actionsCmd(view)) ctx.ui.notify(t("Der Language-Server bietet keine Quick-Fixes."));
}

export const actions: LSPClientExtension = {
  clientCapabilities: {
    textDocument: {
      codeAction: {
        // Ohne Literal-Support liefern viele Server nur Commands statt fertiger Edits.
        codeActionLiteralSupport: {
          codeActionKind: { valueSet: ["", "quickfix", "refactor", "refactor.extract", "refactor.inline", "refactor.rewrite", "source", "source.organizeImports"] },
        },
        isPreferredSupport: true,
        dataSupport: true,
        resolveSupport: { properties: ["edit"] },
      },
    },
  },
  editorExtension: [
    tracker,
    keymap.of([
      { key: "Alt-Enter", run: actionsCmd, preventDefault: true },
      { key: "Mod-.", run: actionsCmd, preventDefault: true },
    ]),
  ],
};
