// Symbolsuche (Quick Open "@" und "#") und dieselben Listen fuer Claudes Werkzeug. Startet keinen Server.
import type { SymbolItem } from "../../lib/plugins/atelier-editor";
import * as client from "./client.ts";
import { ctx } from "./host.ts";
import { serverFor } from "./servers.ts";
import { flatSymbols, type Sym, type Syms } from "./symbols.logic.ts";
import { uriPath } from "./uri.ts";
import type { StoreWorkspace } from "./workspace.ts";

/** col: ab 1, wie SymbolItem es will. */
function hits(project: string, syms: Sym[], path?: string): SymbolItem[] {
  return syms.flatMap((s) => {
    const p = s.uri ? uriPath(project, s.uri) : path;
    return p ? [{ path: p, name: s.name, container: s.container, line: s.at.line + 1, col: s.at.character + 1 }] : [];
  });
}

/** Auf schon startende Server warten, aber kuerzer als die 3 s, nach denen Quick Open die ganze Quelle verwirft. */
const started = (project: string, server?: string) => Promise.race([Promise.all(client.startsOf(project, server)), new Promise((r) => setTimeout(r, 2500))]);

/** Symbole der Datei; nur ueber einen laufenden Server, bei dem sie geoeffnet ist. */
export async function documentSymbols(project: string, path: string): Promise<SymbolItem[]> {
  const sv = serverFor(path);
  if (sv) await started(project, sv.server);
  const c = sv && client.clientOf(project, sv.server);
  const f = c && (c.workspace as StoreWorkspace).byPath(path);
  if (!c || !f || c.serverCapabilities?.documentSymbolProvider === false) return [];
  c.sync();
  const res = await c.request<unknown, Syms>("textDocument/documentSymbol", { textDocument: { uri: f.uri } });
  return hits(project, flatSymbols(res), path);
}

/** Symbole im Projekt ueber alle laufenden Server; Treffer ausserhalb des Projekts fallen weg. */
export async function workspaceSymbols(project: string, query: string): Promise<SymbolItem[]> {
  await started(project);
  const lists = await Promise.all(
    client.clientsOf(project).map(async (c) => {
      if (c.serverCapabilities?.workspaceSymbolProvider === false) return [];
      return c.request<unknown, Syms>("workspace/symbol", { query }).then(
        (r) => hits(project, flatSymbols(r)),
        () => [],
      );
    }),
  );
  return lists.flat();
}

export function startSymbols() {
  ctx.editor.registerSymbols({ document: (d) => documentSymbols(d.project, d.path), workspace: (query, project) => workspaceSymbols(project, query) });
}
