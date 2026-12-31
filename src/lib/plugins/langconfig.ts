// JSONC und language-configuration.json einer Sprache (contributes.languages[].configuration). Reine Funktionen; alles ist fremde
// Eingabe: was nicht passt, faellt weg. Regulaere Ausdruecke bleiben Text, ausgefuehrt werden sie nur mit Grenzen (textmate.ts).

/** Kommentare und haengende Kommas entfernen (Strings bleiben unberuehrt). Ein Durchlauf: linear auch bei kaputter Eingabe. */
export function stripJsonc(src: string): string {
  const out: string[] = [];
  let comma = -1;
  // Offene Strings und Blockkommentare passen bis zum Zeilen- bzw. Dateiende und bleiben stehen (JSON.parse meldet sie).
  for (const [m] of src.replace(/^\uFEFF/, "").matchAll(/"(?:[^"\\\n]|\\.)*"?|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\s+|[^"/\s,}\]]+|[\s\S]/g)) {
    if (m.startsWith("//") || (m.startsWith("/*") && m.length > 3 && m.endsWith("*/"))) {
      out.push(" ");
      continue;
    }
    if (!/^\s/.test(m)) {
      if (comma >= 0 && (m === "}" || m === "]")) out[comma] = "";
      comma = m === "," ? out.length : -1;
    }
    out.push(m);
  }
  return out.join("");
}

export type Pair = [string, string];
export type Pattern = { source: string; ignoreCase: boolean };
export type EnterRule = { before?: Pattern; after?: Pattern; previous?: Pattern; indent: "none" | "indent" | "outdent" | "indentOutdent"; append: string; remove: number };
export type LangConfig = {
  line?: string;
  block?: Pair;
  brackets: Pair[];
  autoClose: Pair[];
  surround: Pair[];
  increase?: Pattern;
  decrease?: Pattern;
  markers?: { start: Pattern; end: Pattern };
  onEnter: EnterRule[];
};

const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, 200) : []);
const str = (v: unknown, max = 40): string | undefined => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);
const pair = (v: unknown): Pair | undefined => {
  const [a, b] = Array.isArray(v) ? v : [obj(v).open, obj(v).close];
  return str(a) && str(b) ? [a as string, b as string] : undefined;
};
const pairs = (v: unknown) => arr(v).map(pair).filter((p) => !!p);
/** "pattern" oder { pattern, flags }. */
const pattern = (v: unknown): Pattern | undefined => {
  const source = str(typeof v === "string" ? v : obj(v).pattern, 2000);
  return source ? { source, ignoreCase: String(obj(v).flags ?? "").includes("i") } : undefined;
};

export function parseLangConfig(text: string): LangConfig {
  const c = obj(JSON.parse(stripJsonc(text)));
  const comments = obj(c.comments);
  const rules = obj(c.indentationRules);
  const markers = obj(obj(c.folding).markers);
  const [start, end] = [pattern(markers.start), pattern(markers.end)];
  const onEnter = arr(c.onEnterRules).flatMap((r): EnterRule[] => {
    const o = obj(r);
    const action = obj(o.action);
    const indent = (["none", "indent", "outdent", "indentOutdent"] as const).find((x) => x === action.indent);
    const before = pattern(o.beforeText);
    if (!indent || !before) return [];
    const remove = typeof action.removeText === "number" ? Math.max(0, Math.min(20, action.removeText)) : 0;
    return [{ before, after: pattern(o.afterText), previous: pattern(o.previousLineText), indent, append: str(action.appendText) ?? "", remove }];
  });
  return {
    line: str(comments.lineComment) ?? str(obj(comments.lineComment).comment),
    block: pair(comments.blockComment),
    brackets: pairs(c.brackets),
    autoClose: pairs(c.autoClosingPairs),
    surround: pairs(c.surroundingPairs),
    increase: pattern(rules.increaseIndentPattern),
    decrease: pattern(rules.decreaseIndentPattern),
    markers: start && end ? { start, end } : undefined,
    onEnter,
  };
}
