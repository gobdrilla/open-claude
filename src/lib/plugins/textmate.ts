// TextMate-Grammatik und language-configuration.json als CodeMirror-Sprache: Rueckfall fuer Sprachen ohne Lezer-Grammatik im Kern
// (declared.ts laedt dieses Modul erst, wenn ein Dokument es braucht; wasm und vscode-textmate bleiben aus dem Startbuendel).
// Grammatik und Regeln sind fremde Eingabe: alles laeuft in Oniguruma (auch die Regeln aus language-configuration.json, nie als
// JS-RegExp), mit Laengengrenze je Zeile, und was zu langsam oder fehlerhaft ist, wird abgeschaltet.
// shortcut: Oniguruma gibt nur je Startposition auf (wie in VS Code); eine einzige Suche kann eine lange Zeile Sekunden bis
// Minuten blockieren, erst danach greift die Abschaltung. Tokenisieren in einen Worker verlegen, wenn das vorkommt.
import { indentService, indentUnit, foldService, LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language";
import { EditorSelection, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { INITIAL, parseRawGrammar, Registry, type IRawGrammar, type StateStack } from "vscode-textmate";
import { createOnigScanner, createOnigString, loadWASM } from "vscode-oniguruma";
import onigUrl from "vscode-oniguruma/release/onig.wasm?url";
import { parseLangConfig, stripJsonc, type LangConfig, type Pattern } from "./langconfig.ts";
import { lineBreaker, tagOf } from "./tmscope.ts";

/** Laengere Zeilen nur bis hier faerben: die Kosten einer Suche wachsen mit der Zeilenlaenge. */
const MAX_LINE = 2000;
/**
 * timeLimit je Zeile (greift nur zwischen Treffern). Ein entgleister Ausdruck kostet oft 70 bis 200 ms, eine gewoehnliche Zeile
 * unter 5 ms: ab SLOW_MS (plus Laenge) gilt sie als langsam (Abschaltung: lineBreaker).
 */
const LINE_MS = 100;
const SLOW_MS = 30;
/** Regeln aus language-configuration.json: laengere Zeilen nicht pruefen; nach STUCK_MS einmal oder RULE_MS zweimal ist der Ausdruck aus. */
const RULE_LINE = 500;
const RULE_MS = 20;
const RULE_STRIKES = 2;
const STUCK_MS = 1000;

let onig: Promise<void> | undefined;
const ready = () => (onig ??= fetch(onigUrl).then((r) => r.arrayBuffer()).then((b) => loadWASM(b)));

const raw = (text: string): IRawGrammar => (text.trimStart().startsWith("<") ? parseRawGrammar(text, "grammar.plist") : (JSON.parse(stripJsonc(text)) as IRawGrammar));

type Token = { end: number; name: string | null };
type State = { stack: StateStack; tokens: Token[]; i: number };

/** error fehlt = zu langsam. */
type OnOff = (error?: unknown) => void;

async function parser(scopeName: string, grammars: Record<string, string>, onOff: OnOff, free: (() => void)[]): Promise<StreamParser<State>> {
  const registry = new Registry({
    onigLib: Promise.resolve({ createOnigScanner, createOnigString }),
    loadGrammar: async (scope) => (Object.hasOwn(grammars, scope) ? raw(grammars[scope]) : null),
  });
  let off = false;
  free.push(() => {
    off = true;
    registry.dispose();
  });
  const grammar = await registry.loadGrammar(scopeName);
  if (!grammar) throw new Error(`scopeName ${scopeName}`);
  const tooSlow = lineBreaker();
  const line = (text: string, state: State) => {
    state.tokens = [];
    state.i = 0;
    if (off) return;
    const cut = text.length > MAX_LINE;
    const part = cut ? text.slice(0, MAX_LINE) : text;
    const t = performance.now();
    let r: ReturnType<typeof grammar.tokenizeLine>;
    try {
      r = grammar.tokenizeLine(part, state.stack, LINE_MS);
    } catch (e) {
      // Ein ungueltiger Ausdruck faellt erst hier auf; durchgereicht liesse sich die Datei nicht oeffnen.
      off = true;
      onOff(e);
      return;
    }
    const ms = performance.now() - t;
    if (tooSlow(ms, r.stoppedEarly || ms > SLOW_MS + part.length / 200, !part)) {
      off = true;
      onOff();
    }
    for (const tok of r.tokens) {
      const end = Math.min(tok.endIndex, cut ? MAX_LINE : text.length);
      const last = state.tokens[state.tokens.length - 1];
      if (end <= (last?.end ?? 0)) continue;
      const name = tagOf(tok.scopes);
      if (last && last.name === name) last.end = end;
      else state.tokens.push({ end, name });
    }
    // Abgebrochene oder gekuerzte Zeile: der Zustand davor gilt weiter, der halbe waere falsch.
    if (!cut && !r.stoppedEarly) state.stack = r.ruleStack;
  };
  return {
    startState: () => ({ stack: INITIAL, tokens: [], i: 0 }),
    copyState: (s) => ({ ...s }),
    blankLine: (s) => line("", s),
    token(stream, state) {
      if (stream.sol()) line(stream.string, state);
      const tok = state.tokens[state.i++];
      if (!tok || tok.end <= stream.pos) {
        stream.skipToEnd();
        return null;
      }
      stream.pos = tok.end;
      return tok.name;
    },
  };
}

/** Ausdruck aus einer language-configuration als Pruefung; ungueltig oder zu langsam = passt nie. */
function guarded(p: Pattern | undefined, free: (() => void)[]): ((text: string) => boolean) | undefined {
  if (!p) return undefined;
  let scanner: ReturnType<typeof createOnigScanner> | null;
  try {
    scanner = createOnigScanner([(p.ignoreCase ? "(?i)" : "") + p.source]);
  } catch (e) {
    console.warn(p.source, e);
    return undefined;
  }
  let strikes = 0;
  const drop = () => {
    scanner?.dispose();
    scanner = null;
  };
  free.push(drop);
  return (text) => {
    if (!scanner || text.length > RULE_LINE) return false;
    const t = performance.now();
    const hit = !!scanner.findNextMatchSync(text, 0);
    const ms = performance.now() - t;
    if (ms > STUCK_MS || (ms > RULE_MS && ++strikes === RULE_STRIKES)) drop();
    return hit;
  };
}

/** Einrueckung, Enter-Regeln, Faltmarken, Umschliessen. */
function services(c: LangConfig, decrease: ((text: string) => boolean) | undefined, free: (() => void)[]): Extension[] {
  const out: Extension[] = [];
  const increase = guarded(c.increase, free);
  const opens = (s: string) => c.brackets.some(([o]) => s.endsWith(o)) || !!increase?.(s);
  const closes = (s: string) => c.brackets.some(([, x]) => s.startsWith(x)) || !!decrease?.(s);
  if (c.brackets.length || increase || decrease)
    out.push(
      indentService.of((cx, pos) => {
        // Vorige nicht leere Zeile; beim Enter zuerst der Teil vor dem Umbruch (cx.lineAt liefert ihn beim Doppelumbruch nicht).
        const { doc } = cx.state;
        const at = doc.lineAt(pos);
        let prev = cx.simulatedBreak === pos ? at.text.slice(0, pos - at.from) : "";
        for (let n = at.number - 1; !prev.trim() && n >= Math.max(1, at.number - 100); n--) prev = doc.line(n).text;
        if (!prev.trim()) return null;
        const here = cx.textAfterPos(pos).trim();
        const step = (opens(prev.trimEnd()) ? 1 : 0) - (here && closes(here) ? 1 : 0);
        return Math.max(0, cx.countColumn(prev, prev.length - prev.trimStart().length) + step * cx.unit);
      }),
    );

  const rules = c.onEnter.map((r) => ({ ...r, before: guarded(r.before, free), after: guarded(r.after, free), previous: guarded(r.previous, free) }));
  if (rules.length)
    out.push(
      Prec.high(
        keymap.of([
          {
            key: "Enter",
            run(view) {
              const { state } = view;
              const sel = state.selection.main;
              if (state.readOnly || !sel.empty || state.selection.ranges.length > 1) return false;
              const l = state.doc.lineAt(sel.head);
              const [before, after] = [l.text.slice(0, sel.head - l.from), l.text.slice(sel.head - l.from)];
              const prev = l.number > 1 ? state.doc.line(l.number - 1).text : "";
              const r = rules.find((r) => r.before?.(before) && (!r.after || r.after(after)) && (!r.previous || r.previous(prev)));
              if (!r) return false;
              const unit = state.facet(indentUnit);
              const base = /^\s*/.exec(l.text)![0];
              const deeper = base + unit;
              const indent = r.indent === "outdent" ? base.slice(0, Math.max(0, base.length - unit.length)) : r.indent === "none" ? base : deeper;
              const first = "\n" + indent.slice(0, Math.max(0, indent.length - r.remove)) + r.append;
              view.dispatch({
                changes: { from: sel.head, insert: first + (r.indent === "indentOutdent" ? "\n" + base : "") },
                selection: { anchor: sel.head + first.length },
                scrollIntoView: true,
                userEvent: "input",
              });
              return true;
            },
          },
        ]),
      ),
    );

  const start = guarded(c.markers?.start, free);
  const end = guarded(c.markers?.end, free);
  if (start && end)
    out.push(
      foldService.of((state, from, to) => {
        const line = state.doc.lineAt(from);
        if (!start(line.text)) return null;
        // shortcut: sucht hoechstens 5000 Zeilen weit; groessere Bloecke haben keinen Pfeil.
        for (let n = line.number + 1, depth = 1; n <= Math.min(state.doc.lines, line.number + 5000); n++) {
          const l = state.doc.line(n);
          if (start(l.text)) depth++;
          else if (end(l.text) && --depth === 0) return { from: to, to: l.to };
        }
        return null;
      }),
    );

  const around = c.surround.filter(([o]) => o.length === 1);
  if (around.length)
    out.push(
      Prec.high(
        EditorView.inputHandler.of((view, _from, _to, text) => {
          const hit = around.find(([o]) => o === text);
          if (!hit || view.state.readOnly || view.state.selection.ranges.some((r) => r.empty)) return false;
          view.dispatch(
            view.state.changeByRange((r) => ({
              changes: [{ from: r.from, insert: hit[0] }, { from: r.to, insert: hit[1] }],
              range: EditorSelection.range(r.anchor + hit[0].length, r.head + hit[0].length),
            })),
            { userEvent: "input.type" },
          );
          return true;
        }),
      ),
    );
  return out;
}

export type Source = {
  id: string;
  /** Ohne Grammatik gilt nur die Konfiguration. */
  scopeName?: string;
  /** scopeName -> Text der Grammatik (die eigene und eingebettete). */
  grammars: Record<string, string>;
  configuration?: string;
};

/** free sammelt, was beim Entfernen der Sprache freizugeben ist (Registry und Scanner liegen im wasm-Speicher). */
export async function textmateLanguage(src: Source, onOff: OnOff, free: (() => void)[]): Promise<LanguageSupport> {
  await ready();
  const c = src.configuration === undefined ? undefined : parseLangConfig(src.configuration);
  const stream: StreamParser<State> = src.scopeName ? await parser(src.scopeName, src.grammars, onOff, free) : { startState: () => ({ stack: INITIAL, tokens: [], i: 0 }), token: (s) => (s.skipToEnd(), null) };
  const data: Record<string, unknown> = {};
  const decrease = guarded(c?.decrease, free);
  if (c) {
    if (c.line || c.block) data.commentTokens = { line: c.line, block: c.block && { open: c.block[0], close: c.block[1] } };
    // closeBrackets von CodeMirror kennt nur einzelne Zeichen.
    const open = c.autoClose.filter(([o, x]) => o.length === 1 && x.length === 1).map(([o]) => o);
    if (open.length) data.closeBrackets = { brackets: open };
    // indentOnInput ruft nur test() auf: hier mit derselben Grenze wie alle Regeln statt als JS-RegExp.
    const closing = c.brackets.map(([, x]) => x);
    data.indentOnInput = { test: (s: string) => closing.includes(s.trimStart()) || !!decrease?.(s) };
  }
  return new LanguageSupport(StreamLanguage.define({ ...stream, name: src.id, languageData: data }), c ? services(c, decrease, free) : []);
}
