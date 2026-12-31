// LSP inlay hints (types, parameter names) as muted inline widgets. An LSPClient extension (features.ts): it needs the
// LSPPlugin of the view. The setting "inlay" decides whether the server is asked at all; a change asks at once.
import { Decoration, EditorView, LSPPlugin, StateEffect, ViewPlugin, WidgetType, type DecorationSet, type LSPClientExtension, type Range, type ViewUpdate } from "./cm.ts";
import type { Disposable } from "../../lib/plugins/atelier-editor";
import { ctx } from "./host.ts";
import { inlayLabel, inlaySide, retryMs, type InlayHint } from "./inlay.logic.ts";

/** Ask the server again (workspace/inlayHint/refresh, client.ts). */
export const refreshInlay = StateEffect.define<null>();
const setHints = StateEffect.define<DecorationSet>();
const DELAY = 400;

class HintWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly pad: string,
  ) {
    super();
  }
  eq(o: HintWidget) {
    return o.text === this.text && o.pad === this.pad;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-inlay-hint" + this.pad;
    s.textContent = this.text;
    return s;
  }
}

const plugin = ViewPlugin.fromClass(
  class {
    deco = Decoration.none;
    timer: ReturnType<typeof setTimeout> | undefined;
    /** Bumped on every change that makes a running request stale. */
    seq = 0;
    tries = 0;
    /** Kopie des Schalters: nach dem Ausschalten der Erweiterung liest kein laufender Abruf mehr ctx. */
    on: boolean;
    off: Disposable;
    constructor(readonly view: EditorView) {
      this.on = ctx.settings.get<boolean>("inlay");
      this.off = ctx.settings.onDidChange(({ key }) => {
        if (key !== "inlay") return;
        this.on = ctx.settings.get<boolean>("inlay");
        // Holen oder leeren, nicht erst beim naechsten Tippen.
        this.schedule(0);
      });
      this.schedule(0);
    }
    update(u: ViewUpdate) {
      for (const tr of u.transactions)
        for (const e of tr.effects) {
          if (e.is(setHints)) this.deco = e.value;
          else if (e.is(refreshInlay)) {
            this.tries = 0;
            this.schedule(0);
          }
        }
      if (u.docChanged) this.deco = this.deco.map(u.changes);
      if (u.docChanged || u.viewportChanged) this.schedule(DELAY);
    }
    schedule(ms: number) {
      this.seq++;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.fetch(), ms);
    }
    async fetch() {
      const seq = this.seq;
      const view = this.view;
      const lsp = LSPPlugin.get(view);
      if (!lsp) return;
      await lsp.client.initializing;
      let hints: InlayHint[] = [];
      if (this.on) {
        if (!lsp.client.serverCapabilities?.inlayHintProvider) return;
        lsp.client.sync();
        const { from, to } = view.viewport;
        const res = await lsp.client
          .request<unknown, InlayHint[] | null>("textDocument/inlayHint", {
            textDocument: { uri: lsp.uri },
            range: { start: lsp.toPosition(from), end: lsp.toPosition(to) },
          })
          .then(
            (r) => r ?? [],
            (e) => {
              const ms = retryMs(e, this.tries);
              if (ms !== null && seq === this.seq) {
                this.tries++;
                this.schedule(ms);
              }
              return null;
            },
          );
        // Error: keep the old hints until the next round.
        if (!res) return;
        this.tries = 0;
        hints = res;
      }
      if (seq !== this.seq || !view.dom.isConnected || (!hints.length && !this.deco.size)) return;
      const doc = view.state.doc;
      const ranges: Range<Decoration>[] = hints.filter((h) => h.position.line < doc.lines).map((h) => {
        const pad = (h.paddingLeft ? " cm-inlay-pl" : "") + (h.paddingRight ? " cm-inlay-pr" : "");
        const pos = Math.min(lsp.fromPosition(h.position, doc), doc.length);
        return Decoration.widget({ widget: new HintWidget(inlayLabel(h.label), pad), side: inlaySide(h) }).range(pos);
      });
      view.dispatch({ effects: setHints.of(Decoration.set(ranges, true)) });
    }
    destroy() {
      clearTimeout(this.timer);
      this.seq++;
      this.off.dispose();
    }
  },
  { decorations: (p) => p.deco },
);

const theme = EditorView.baseTheme({
  ".cm-inlay-hint": {
    color: "var(--muted-foreground)",
    backgroundColor: "color-mix(in oklab, var(--muted) 70%, transparent)",
    borderRadius: "3px",
    padding: "0 0.3em",
    fontSize: "0.9em",
    whiteSpace: "pre",
  },
  ".cm-inlay-pl": { marginLeft: "0.4em" },
  ".cm-inlay-pr": { marginRight: "0.4em" },
});

export const inlayHints: LSPClientExtension = {
  clientCapabilities: { textDocument: { inlayHint: {} }, workspace: { inlayHint: { refreshSupport: true } } },
  editorExtension: [plugin, theme],
};
