// Claudes MCP-Werkzeug "lsp" (src-tauri/src/ide.rs): Navigation, Typen, Symbole, Quick-Fixes, Umbenennen und Formatieren ueber die
// Language-Server des Editors. src/lib/agent.svelte.ts ruft es als "lsp__lsp", nachdem er den Editor geoeffnet und gepollt hat.
import type { McpCall } from "../../lib/plugins/atelier-editor";
import { codeActions, runAction } from "./actions.ts";
import * as client from "./client.ts";
import { getIndentUnit, indentUnit, type LSPClient, type Text } from "./cm.ts";
import { diagnosticsAt } from "./diagnostics.ts";
import { applyWorkspaceEdit, withPositions } from "./edits.ts";
import { formatting } from "./format.ts";
import { ctx } from "./host.ts";
import { t } from "./i18n.ts";
import { toLocs, uniqueLocs, type Loc } from "./nav.logic.ts";
import { editsOf, renameSummary, type LspPos, type WorkspaceEdit } from "./position.ts";
import { accessOf, commandOf, hintOf, runnable, serverFor } from "./servers.ts";
import { documentSymbols, workspaceSymbols } from "./symbols.ts";
import { uriPath } from "./uri.ts";
import type { File, StoreWorkspace } from "./workspace.ts";

type Args = {
  operation?: string;
  path?: string;
  line?: number;
  end_line?: number;
  symbol?: string;
  column?: number;
  query?: string;
  new_name?: string;
  title?: string;
};
type Marked = string | { language: string; value: string };
type Hover = { contents: Marked | Marked[] | { kind: string; value: string } };
const markdown = (m: Marked) => (typeof m === "string" ? m : "```" + m.language + "\n" + m.value + "\n```");
type At = { client: LSPClient; ws: StoreWorkspace; f: File };

/** Client mit der Datei offen beim Server, auf dem Stand des Puffers oder, ohne Editor, der Platte. */
async function fileAt(project: string, path: string): Promise<At> {
  // Gleiche Freigabe wie im Editor. Ohne sie nie bis zum spawn: der oeffnete die Frage, und Claude darf sie nicht ausloesen.
  const sv = serverFor(path);
  if (!sv) throw new Error(t("Kein Language-Server für {path}.", { path }));
  const granted = (await accessOf(ctx, project, sv.server)) === "granted";
  // Fehlt das Programm, fragt der Editor nie: "zulassen" waere ein falscher Rat.
  if (!granted && !(await runnable(ctx, project, sv.server))) throw new Error(t("{command} nicht gefunden. Installieren: {hint}", { command: commandOf(sv.server), hint: hintOf(sv.server) || commandOf(sv.server) }));
  if (!granted) throw new Error(t("Language-Server sind für dieses Projekt nicht erlaubt: der Nutzer muss sie im Editor zulassen."));
  const c = await client.request(project, path);
  if (!c) {
    const state = client.stateOf(project, sv.server);
    throw new Error((state?.phase === "failed" ? state.error : client.failureOf(project, sv.server)) ?? t("Language-Server {server} läuft nicht.", { server: commandOf(sv.server) }));
  }
  const ws = c.workspace as StoreWorkspace;
  const [mtime] = await ctx.fs.mtimes([path], { project });
  // textOf schluckt Lesefehler, Claude soll den Grund sehen.
  const text = (await ws.textOf(path)) ?? (await ctx.fs.read(path, { project }));
  let f = ws.byPath(path);
  if (!f) {
    ws.openBackground(path, text, mtime ?? -1);
    f = ws.byPath(path)!;
  } else if (!f.view && f.doc.toString() !== text) {
    // Inzwischen auf der Platte geaendert (Claudes eigene Edits): der Server braucht den neuen Text.
    ws.setText(f, text);
    if (f.mtime !== undefined) f.mtime = mtime ?? -1;
  }
  c.sync();
  return { client: c, ws, f };
}

const docOf = (project: string, path: string) => ctx.editor.documents().find((d) => d.project === project && d.path === path);
const openPaths = (project: string) => ctx.editor.documents().filter((d) => d.project === project).map((d) => d.path);

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Zeile ab 1 mit symbol (erster ganzes-Wort-Treffer, sonst erster) oder column ab 1 als LSP-Position. */
function posOf(doc: Text, a: Args): LspPos {
  if (!a.line || a.line < 1 || a.line > doc.lines) throw new Error(t("line fehlt oder liegt außerhalb der Datei (1–{n}).", { n: doc.lines }));
  const text = doc.line(a.line).text;
  if (!a.symbol) return { line: a.line - 1, character: Math.min(Math.max(0, (a.column ?? 1) - 1), text.length) };
  const m = new RegExp(`(?<![\\w$])${esc(a.symbol)}(?![\\w$])`).exec(text);
  const i = m ? m.index : text.indexOf(a.symbol);
  if (i < 0) throw new Error(t("„{symbol}“ steht nicht in Zeile {line}: {text}", { symbol: a.symbol, line: a.line, text: text.trim() }));
  return { line: a.line - 1, character: i };
}

/** Fundstellen als "pfad:zeile:spalte  code" (ab 1), hoechstens 200. */
async function where(project: string, ws: StoreWorkspace, locs: Loc[]): Promise<string> {
  if (!locs.length) return t("Nichts gefunden.");
  const docs = new Map<string, ReturnType<StoreWorkspace["requestFile"]>>();
  const all = uniqueLocs(locs);
  const out = await Promise.all(
    all.slice(0, 200).map(async (l) => {
      if (!docs.has(l.uri)) docs.set(l.uri, ws.requestFile(l.uri));
      const doc = (await docs.get(l.uri))?.doc;
      const n = l.range.start.line + 1;
      const code = doc && n <= doc.lines ? doc.line(n).text.trim().slice(0, 200) : "";
      return `${uriPath(project, l.uri) ?? l.uri}:${n}:${l.range.start.character + 1}  ${code}`;
    }),
  );
  return out.join("\n") + (all.length > 200 ? "\n" + t("… {n} weitere", { n: all.length - 200 }) : "");
}

const NAV: Record<string, [string, string]> = {
  definition: ["textDocument/definition", "definitionProvider"],
  type_definition: ["textDocument/typeDefinition", "typeDefinitionProvider"],
  implementation: ["textDocument/implementation", "implementationProvider"],
  references: ["textDocument/references", "referencesProvider"],
};

/** Claudes Edits werden sofort gespeichert (Claude liest von der Platte); Ungespeichertes des Users mischte sich darunter. */
function notDirty(project: string, paths: string[]) {
  const dirty = paths.filter((p) => docOf(project, p)?.dirty);
  if (dirty.length) throw new Error(t("Ungespeicherte Änderungen im Editor: {paths}. Der Nutzer muss erst speichern oder verwerfen.", { paths: dirty.join(", ") }));
}

async function saveAll(project: string, paths: Iterable<string>) {
  for (const p of paths) {
    if (!docOf(project, p)?.dirty || (await ctx.editor.save(p, { project }))) continue;
    throw new Error(t("{path} wurde geändert, aber nicht gespeichert: {why}", { path: p, why: t("auf der Platte inzwischen geändert oder nicht schreibbar") }));
  }
}

async function actionsAt({ client: c, ws, f }: At, a: Args) {
  if (!c.serverCapabilities?.codeActionProvider) throw new Error(t("Der Language-Server bietet keine Code-Aktionen."));
  const start = posOf(f.doc, a);
  const last = Math.min(Math.max(a.end_line ?? a.line!, a.line!), f.doc.lines);
  const range = { start, end: a.end_line ? { line: last - 1, character: f.doc.line(last).length } : start };
  return codeActions(c, f.uri, range, diagnosticsAt(ws.project, f.path, range));
}

/** Einrueckung fuers Formatieren; anders als beim Speichern auch ohne Editor. */
function formatOptions(f: File) {
  const st = f.view?.state;
  if (st) return { tabSize: getIndentUnit(st), insertSpaces: !st.facet(indentUnit).includes("\t") };
  // Ohne Editor entscheidet die Datei: Tabs, wenn eine Zeile damit beginnt, sonst die kleinste Einrueckung (4, falls keine).
  const text = f.doc.toString();
  const spaces = [...text.matchAll(/^( +)[^\s*]/gm)].reduce((n, m) => Math.min(n, m[1].length), Infinity);
  return { tabSize: spaces === Infinity ? 4 : spaces, insertSpaces: !/^\t/m.test(text) };
}

export async function lspTool(args: Record<string, unknown>, { project }: McpCall): Promise<string> {
  const a = args as Args;
  const op = a.operation ?? "";
  // Antworten nennen auch Stellen in anderen Dateien: was der Server ohne Editor offen hat, erst auf den Stand der Platte.
  for (const c of client.clientsOf(project)) await (c.workspace as StoreWorkspace).fromDisk();
  if (op === "workspace_symbols") {
    if (a.path) await fileAt(project, a.path);
    const hits = await workspaceSymbols(project, a.query ?? "");
    if (!hits.length) return a.path ? t("Nichts gefunden.") : t("Nichts gefunden. Ohne path werden nur bereits laufende Server gefragt.");
    return hits.slice(0, 200).map((h) => `${h.name}${h.container ? ` (${h.container})` : ""}  ${h.path}:${h.line}`).join("\n");
  }
  if (!a.path) throw new Error(t("path fehlt."));
  const at = await fileAt(project, a.path);
  const { client: c, ws, f } = at;
  const caps = c.serverCapabilities ?? {};
  const doc = { textDocument: { uri: f.uri } };
  const nav = NAV[op];
  if (nav) {
    if (!(caps as Record<string, unknown>)[nav[1]]) throw new Error(t("Der Language-Server kann {op} nicht.", { op }));
    const params = { ...doc, position: posOf(f.doc, a), ...(op === "references" ? { context: { includeDeclaration: true } } : {}) };
    return where(project, ws, toLocs(await c.request<unknown, Parameters<typeof toLocs>[0]>(nav[0], params)));
  }
  switch (op) {
    case "hover": {
      const r = await c.request<unknown, Hover | null>("textDocument/hover", { ...doc, position: posOf(f.doc, a) });
      const h = r?.contents;
      if (!h || (Array.isArray(h) && !h.length)) return t("Keine Information an dieser Stelle.");
      return Array.isArray(h) ? h.map(markdown).join("\n\n") : typeof h === "string" || "language" in h ? markdown(h) : h.value;
    }
    case "document_symbols": {
      const hits = await documentSymbols(project, f.path);
      return hits.length ? hits.map((h) => `${h.name}${h.container ? ` (${h.container})` : ""}  :${h.line}`).join("\n") : t("Nichts gefunden.");
    }
    case "code_actions": {
      const list = await actionsAt(at, a);
      return list.length ? list.map((x) => `${x.title}${x.isPreferred ? " *" : ""}`).join("\n") : t("Keine Code-Aktionen an dieser Stelle.");
    }
    case "apply_code_action": {
      const hit = (await actionsAt(at, a)).find((x) => x.title === a.title);
      if (!hit) throw new Error(t("Keine Code-Aktion „{title}“ an dieser Stelle; code_actions listet sie.", { title: a.title ?? "" }));
      const open = openPaths(project);
      notDirty(project, open);
      await runAction(c, hit);
      await saveAll(project, open);
      return t("Angewendet und gespeichert: {title}", { title: hit.title });
    }
    case "rename": {
      if (!a.new_name) throw new Error(t("new_name fehlt."));
      if (!caps.renameProvider) throw new Error(t("Der Language-Server kann nicht umbenennen."));
      const position = posOf(f.doc, a);
      const sum = await withPositions(c, async (pos) => {
        const edits = editsOf(await c.request<unknown, WorkspaceEdit>("textDocument/rename", { ...doc, position, newName: a.new_name }));
        const paths = edits.flatMap((e) => uriPath(project, e.uri) ?? []);
        notDirty(project, paths);
        await applyWorkspaceEdit(ws, edits, pos);
        await saveAll(project, paths);
        return renameSummary(project, edits);
      });
      if (!sum.count) return t("Nichts zum Umbenennen gefunden.");
      return t("{count} Stellen geändert und gespeichert:", { count: sum.count }) + "\n" + sum.files.map((x) => `${x.name}  ${x.detail}`).join("\n");
    }
    case "format": {
      if (!caps.documentFormattingProvider) throw new Error(t("Der Language-Server kann diese Datei nicht formatieren."));
      notDirty(project, [f.path]);
      const options = formatOptions(f);
      const n = await withPositions(c, async (pos) => {
        const edits = await formatting(c, f.uri, options);
        if (!edits?.length) return 0;
        await applyWorkspaceEdit(ws, [{ uri: f.uri, edits }], pos);
        await saveAll(project, [f.path]);
        return edits.length;
      });
      return n ? t("Formatiert und gespeichert.") : t("Schon formatiert.");
    }
  }
  throw new Error(t("Unbekannte operation: {op}", { op }));
}

export function startTool() {
  // Ohne Manifest-Eintrag: diesen Namen laesst der Host nur der mitgelieferten "lsp" durch.
  ctx.mcp.registerTool("lsp", lspTool);
}
