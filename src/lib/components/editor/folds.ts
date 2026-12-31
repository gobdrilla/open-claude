// Faltbereiche von aussen (Language-Server, ctx.cm.registerFolding) where the grammar has none. Grammar folds win (their
// placeholder sits inside the braces), and so do declarations whose brace opens on the next line (Allman style): the grammar
// folds there. Ahead of the indentation fallback, which only guesses.
import { Prec, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { foldService } from "@codemirror/language";
import { grammarFold, probingGrammar } from "./cm.ts";
import { foldsChanged } from "./setup.ts";

/** Lines from 1. ranges refer to doc; null or undefined keeps the old ones. */
type Answer = { doc: Text; ranges: { startLine: number; endLine: number }[] } | null | undefined;
/** Start of the first and of the last folded line, mapped through edits until the next answer. */
type Span = { from: number; to: number };

const DELAY = 600;

/** One source of ranges with its own state; a new version() asks again. */
export function folding(fetch: (view: EditorView) => Promise<Answer>, version: () => number = () => 0): Extension {
  const setSpans = StateEffect.define<Span[]>();

  const field = StateField.define<Span[]>({
    create: () => [],
    update(v, tr) {
      for (const e of tr.effects) if (e.is(setSpans)) return e.value;
      return tr.docChanged && v.length ? v.map((s) => ({ from: tr.changes.mapPos(s.from), to: tr.changes.mapPos(s.to) })) : v;
    },
  });

  const service = Prec.high(
    foldService.of((state, from, to) => {
      const spans = state.field(field, false);
      if (!spans?.length || probingGrammar()) return null;
      const doc = state.doc;
      const line = doc.lineAt(from);
      // Largest range starting on this line (servers report nested ones on the same line too).
      let end = 0;
      for (const s of spans) if (s.from >= line.from && s.from <= to) end = Math.max(end, doc.lineAt(s.to).number);
      if (end <= line.number || grammarFold(state, from, to)) return null;
      if (line.number < doc.lines && /^\s*\{\s*$/.test(doc.line(line.number + 1).text)) return null;
      return { from: line.to, to: doc.line(end).to };
    }),
  );

  const plugin = ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | undefined;
      seq = 0;
      asked = version();
      readonly view: EditorView;
      // Keine parameter properties: node --test (Strip-Only-TypeScript) kann sie nicht.
      constructor(view: EditorView) {
        this.view = view;
        this.schedule(0);
      }
      update(u: ViewUpdate) {
        if (this.asked !== version()) {
          this.asked = version();
          this.schedule(0);
        } else if (u.docChanged) this.schedule(DELAY);
      }
      schedule(ms: number) {
        this.seq++;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.run().catch((e) => console.error("folding", e)), ms);
      }
      async run() {
        const seq = this.seq;
        const res = await fetch(this.view);
        // Typed since: the next round answers.
        if (seq !== this.seq || !res) return;
        const { doc, ranges } = res;
        const spans: Span[] = [];
        for (const { startLine, endLine } of ranges) {
          if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine <= startLine || endLine > doc.lines) continue;
          spans.push({ from: doc.line(startLine).from, to: doc.line(endLine).from });
        }
        this.view.dispatch({ effects: [setSpans.of(spans), foldsChanged.of(null)] });
      }
      destroy() {
        clearTimeout(this.timer);
        this.seq++;
      }
    },
  );

  return [field, service, plugin];
}
