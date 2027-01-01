// References (Shift+F12) as a panel under the text, grouped by file. Own panel: the one of @codemirror/lsp-client 6.3.0 has
// its own look, shows URIs, reads a file once per hit and takes the editor's panels down for a file that is not open.
import { EditorView, LSPPlugin, StateEffect, StateField, keymap, showDialog, showPanel, type Command, type Extension, type PanelConstructor, type Text } from "./cm.ts";
import { ctx } from "./host.ts";
import { t } from "./i18n.ts";
import { docsOf, goto } from "./nav.ts";
import { toLocs, uniqueLocs, type Loc } from "./nav.logic.ts";
import { shownPath } from "./uri.ts";
import type { StoreWorkspace } from "./workspace.ts";

const setRefs = StateEffect.define<PanelConstructor | null>();
const field = StateField.define<PanelConstructor | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setRefs)) return e.value;
    return v;
  },
  provide: (f) => showPanel.from(f),
});

function close(view: EditorView) {
  view.dispatch({ effects: setRefs.of(null) });
  view.focus();
}

function el(parent: HTMLElement, tag: string, cls: string, text = "") {
  const e = parent.appendChild(document.createElement(tag));
  e.className = cls;
  e.textContent = text;
  return e;
}

function panel(locs: Loc[], docs: Map<string, Text | undefined>, project: string, open: (view: EditorView, loc: Loc) => void, done: () => void): PanelConstructor {
  return (view) => {
    const dom = document.createElement("div");
    dom.className = "cm-refs";
    const head = el(dom, "div", "cm-refs-head");
    const title = locs.length === 1 ? t("1 Fundstelle") : t("{n} Fundstellen", { n: locs.length });
    el(head, "span", "", title);
    const x = el(head, "button", ctx.ui.classes.button({ variant: "ghost", size: "icon-sm" }), "×") as HTMLButtonElement;
    x.type = "button";
    x.title = t("Schließen (Esc)");
    x.setAttribute("aria-label", x.title);
    x.onclick = () => close(view);
    const list = el(dom, "div", "cm-refs-list");
    list.tabIndex = 0;
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", title);

    let sel = 0;
    let file = "";
    const rows = locs.map((l, i) => {
      if (l.uri !== file) el(list, "div", "cm-refs-file", shownPath(project, (file = l.uri))).setAttribute("role", "presentation");
      const row = el(list, "div", "cm-refs-row");
      row.id = `cm-ref-${i}`;
      row.setAttribute("role", "option");
      const { start, end } = l.range;
      const doc = docs.get(l.uri);
      const text = doc && start.line < doc.lines ? doc.line(start.line + 1).text : "";
      const from = Math.min(start.character, text.length);
      const to = end.line === start.line ? Math.min(end.character, text.length) : text.length;
      el(row, "span", "cm-refs-line", String(start.line + 1));
      // At most 80 characters before the hit: a long line must not push it out of sight.
      row.append(text.slice(0, from).trimStart().slice(-80));
      el(row, "strong", "", text.slice(from, to));
      row.append(text.slice(to, to + 200));
      // Only files of the project can be read.
      if (!doc) row.append(t("außerhalb des Projekts"));
      row.onclick = () => (select(i), open(view, l));
      return row;
    });
    const select = (i: number) => {
      rows[sel].removeAttribute("aria-selected");
      sel = (i + rows.length) % rows.length;
      rows[sel].setAttribute("aria-selected", "true");
      list.setAttribute("aria-activedescendant", rows[sel].id);
      rows[sel].scrollIntoView({ block: "nearest" });
    };
    rows[0].setAttribute("aria-selected", "true");
    list.setAttribute("aria-activedescendant", rows[0].id);
    dom.onkeydown = (e) => {
      if (e.key === "Escape") close(view);
      // Enter on the close button stays its click.
      else if (e.target !== list) return;
      else if (e.key === "ArrowDown" || e.key === "PageDown") select(sel + 1);
      else if (e.key === "ArrowUp" || e.key === "PageUp") select(sel - 1);
      else if (e.key === "Home") select(0);
      else if (e.key === "End") select(rows.length - 1);
      else if (e.key === "Enter") open(view, locs[sel]);
      else return;
      e.preventDefault();
    };
    return { dom, destroy: done };
  };
}

const findReferences: Command = (view) => {
  const plugin = LSPPlugin.get(view);
  if (!plugin || (plugin.client.serverCapabilities && !plugin.client.serverCapabilities.referencesProvider)) return false;
  plugin.client.sync();
  // Positions follow edits made while the panel is open.
  const mapping = plugin.client.workspaceMapping();
  let live = true;
  const done = () => ((live = false), mapping.destroy());
  const ws = plugin.client.workspace as StoreWorkspace;
  void (async () => {
    const res = await plugin.client.request<unknown, Parameters<typeof toLocs>[0]>("textDocument/references", {
      textDocument: { uri: plugin.uri },
      position: plugin.toPosition(view.state.selection.main.head),
      context: { includeDeclaration: true },
    });
    const locs = uniqueLocs(toLocs(res));
    const docs = await docsOf(ws, locs);
    // Switched off or the tab changed meanwhile.
    if (LSPPlugin.get(view) !== plugin || !view.dom.isConnected) return done();
    if (!locs.length) return done(), void showDialog(view, { label: t("Keine Verwendungen"), top: true });
    const open = (v: EditorView, l: Loc) => void goto(v, l, live ? mapping : undefined);
    view.dispatch({ effects: setRefs.of(panel(locs, docs, ws.project, open, done)) });
    view.dom.querySelector<HTMLElement>(".cm-refs-list")?.focus();
  })().catch((e) => {
    done();
    if (LSPPlugin.get(view) === plugin) plugin.reportError(t("Referenzen konnten nicht geladen werden"), e);
  });
  return true;
};

const theme = EditorView.baseTheme({
  ".cm-refs": { backgroundColor: "var(--popover)", color: "var(--popover-foreground)", fontSize: "12px" },
  ".cm-refs-head": {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    padding: "2px 6px 2px 12px",
    fontFamily: "var(--font-sans, system-ui)",
    fontSize: "11px",
    color: "var(--muted-foreground)",
    borderBottom: "1px solid color-mix(in oklch, var(--border) 60%, transparent)",
  },
  ".cm-refs-head > button": { width: "20px", height: "20px", fontSize: "14px" },
  ".cm-refs-list": { maxHeight: "min(14rem, 35vh)", overflowY: "auto", padding: "4px" },
  // Focus stays on the list: its line goes around the selected row, not the whole panel.
  ".cm-refs-list:focus-visible": { outline: "none" },
  ".cm-refs-list:focus-visible > [aria-selected]": { outline: "1px solid var(--ring)", outlineOffset: "-1px" },
  ".cm-refs-file": { padding: "4px 8px 2px", fontFamily: "var(--font-sans, system-ui)", fontSize: "11px", color: "var(--muted-foreground)", overflowWrap: "anywhere" },
  ".cm-refs-row": { padding: "2px 8px", borderRadius: "4px", cursor: "pointer", fontFamily: "var(--font-mono)", whiteSpace: "pre", overflow: "hidden", textOverflow: "ellipsis" },
  ".cm-refs-row:hover": { backgroundColor: "var(--muted)" },
  ".cm-refs-row[aria-selected]": { backgroundColor: "var(--accent)", color: "var(--accent-foreground)" },
  ".cm-refs-line": { display: "inline-block", minWidth: "4ch", marginRight: "12px", textAlign: "right", opacity: "0.6" },
});

export const references: Extension = [
  field,
  theme,
  keymap.of([
    { key: "Shift-F12", run: findReferences, preventDefault: true },
    { key: "Escape", run: (view) => (view.state.field(field) ? (close(view), true) : false) },
  ]),
];
