// Leiste ueber dem Editor: Startfehler oder Absturz mit "Erneut versuchen", waehrend einer Installation ein Hinweis (sie kann
// Minuten dauern). Der normale Start zeigt nichts, er ist kurz und die Leiste schoebe den Text zweimal.
import { retry, stateOf, type State } from "./client.ts";
import { EditorView, showPanel, type Extension } from "./cm.ts";
import { ctx } from "./host.ts";
import { t } from "./i18n.ts";
import { SERVERS } from "./servers.ts";

const theme = EditorView.baseTheme({
  ".cm-lsp-bar": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
    padding: "4px 12px",
    fontSize: "12px",
    lineHeight: "16px",
    color: "var(--muted-foreground)",
    // Die App schaltet Markieren ausserhalb des Textes ab, der Fehlertext soll sich aber kopieren lassen.
    userSelect: "text",
  },
  ".cm-lsp-bar-failed": { padding: "6px 12px", color: "var(--foreground)", backgroundColor: "color-mix(in oklab, var(--warning) 10%, transparent)" },
  ".cm-lsp-bar-failed > svg, .cm-lsp-bar-failed > .cm-lsp-bar-text": { color: "var(--warning)" },
  ".cm-lsp-bar > svg": { width: "14px", height: "14px", flexShrink: "0" },
  ".cm-lsp-bar-text": {
    flex: "1 1 0",
    minWidth: "12rem",
    overflow: "hidden",
    display: "-webkit-box",
    WebkitBoxOrient: "vertical",
    WebkitLineClamp: "3",
    overflowWrap: "break-word",
    whiteSpace: "pre-line",
  },
  // Knoepfe brechen nur gemeinsam um, nie einzeln.
  ".cm-lsp-bar-buttons": { marginLeft: "auto", display: "flex", flexShrink: "0", gap: "6px" },
});

// Lucide triangle-alert, wie in den uebrigen Leisten der App.
const ICON =
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';

/** Je Stand eine Leiste (sonst baute jedes refresh() sie neu); null: ausgeblendet, bis ein neuer kommt. */
const bars = new WeakMap<State, Extension | null>();

/** refresh: die Leisten neu zusammenstellen (nach "Ausblenden"). */
export function bar(project: string, server: string, refresh: () => void): Extension {
  const state = stateOf(project, server);
  if (!state || (state.phase !== "failed" && state.phase !== "installing")) return [];
  let ext = bars.get(state);
  if (ext === undefined) bars.set(state, (ext = [theme, showPanel.of(() => ({ top: true, dom: draw(project, server, state, refresh) }))]));
  return ext ?? [];
}

function draw(project: string, server: string, state: State, refresh: () => void): HTMLElement {
  const dom = document.createElement("div");
  dom.className = "cm-lsp-bar";
  const text = document.createElement("span");
  text.className = "cm-lsp-bar-text";
  dom.append(text);
  if (state.phase !== "failed") {
    text.textContent = t("{command} wird installiert …", { command: SERVERS[server].command });
    return dom;
  }
  text.textContent = state.error;
  dom.classList.add("cm-lsp-bar-failed");
  dom.insertAdjacentHTML("afterbegin", ICON);
  const button = (label: string, variant: "outline" | "ghost", run: () => void) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = ctx.ui.classes.button({ variant, size: "xs" });
    b.textContent = label;
    b.onclick = run;
    return b;
  };
  const buttons = document.createElement("span");
  buttons.className = "cm-lsp-bar-buttons";
  buttons.append(
    button(t("Erneut versuchen"), "outline", () => void retry(project, server)),
    button(t("Ausblenden"), "ghost", () => (bars.set(state, null), refresh())),
  );
  dom.append(buttons);
  return dom;
}
