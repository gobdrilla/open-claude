// Antworten auf textDocument/documentSymbol und workspace/symbol flach, reine Logik.
import type { LspPos, LspRange } from "./position.ts";

type DocSym = { name: string; kind: number; selectionRange: LspRange; children?: DocSym[] };
type SymInfo = { name: string; kind: number; containerName?: string; location: { uri: string; range?: LspRange } };
export type Sym = { name: string; kind: number; container: string; uri?: string; at: LspPos };
export type Syms = (DocSym | SymInfo)[] | null;

/** documentSymbol/workspace/symbol-Antwort flach: verschachtelte DocumentSymbols mit Eltern als Container. */
export function flatSymbols(list: Syms, container = ""): Sym[] {
  return (list ?? []).flatMap((s): Sym[] => {
    if ("location" in s) {
      const at = s.location.range?.start ?? { line: 0, character: 0 };
      return [{ name: s.name, kind: s.kind, container: s.containerName ?? "", uri: s.location.uri, at }];
    }
    const inner = container ? `${container}.${s.name}` : s.name;
    return [{ name: s.name, kind: s.kind, container, at: s.selectionRange.start }, ...flatSymbols(s.children ?? [], inner)];
  });
}
