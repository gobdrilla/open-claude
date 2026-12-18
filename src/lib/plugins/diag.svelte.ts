// Befunde der Plugins (ctx.editor.setDiagnostics): eine Quelle neben den Language-Servern. Schluessel wie lsp.diags ("<projekt>\n<pfad>").
// Problems-Panel und CodePane lesen `pluginDiags` (reaktiv) und fuegen es mit mergeDiags zu lsp.diags; getDiagnostics (Claude) liest Rust,
// dorthin schickt setPluginDiagnostics dieselben Befunde (plugin_diagnostics, je Plugin und Datei ersetzt).
import { invoke } from "@tauri-apps/api/core";
import type { Diagnostic as CmDiagnostic } from "@codemirror/lint";
import type { Text } from "@codemirror/state";
import type { Diagnostic } from "./atelier-editor";
import { toLsp } from "./edits.ts";

type Lsp = ReturnType<typeof toLsp>;
/** Befunde je Datei aus allen Plugins zusammen. */
export const pluginDiags = $state<Record<string, { list: Lsp[] }>>({});
/** Je Datei und Plugin der letzte Stand samt Instanz (Aktivierung), die ihn setzte; Schluessel "<projekt>\n<pfad>\n<plugin>". */
const mine = new Map<string, { inst: number; list: Lsp[] }>();

function rebuild(file: string) {
  const list = [...mine].flatMap(([k, e]) => (k.startsWith(`${file}\n`) ? e.list : []));
  if (list.length) pluginDiags[file] = { list };
  else delete pluginDiags[file];
}

/** Befunde des Plugins fuer die Datei ersetzen ([] loescht). */
export function setPluginDiagnostics(repo: string, path: string, plugin: string, items: Diagnostic[], inst = 0): void {
  const file = `${repo}\n${path}`;
  const list = items.map((d) => toLsp(d, plugin));
  if (list.length) mine.set(`${file}\n${plugin}`, { inst, list });
  else mine.delete(`${file}\n${plugin}`);
  rebuild(file);
  invoke("plugin_diagnostics", { repo, plugin, path, list }).catch(() => {});
}

/** Befunde entfernen, die diese Aktivierung des Plugins gesetzt hat (Ausschalten); die einer neueren bleiben. */
export function clearPluginDiagnostics(plugin: string, inst: number): void {
  for (const [k, e] of [...mine]) {
    if (e.inst !== inst || !k.endsWith(`\n${plugin}`)) continue;
    const [repo, path] = k.split("\n");
    setPluginDiagnostics(repo, path, plugin, []);
  }
}

/** App-Start oder Reload der Webview: Rust haelt noch Befunde der vorigen Sitzung. */
export const resetPluginDiagnostics = (): void => void invoke("plugin_diagnostics_clear").catch(() => {});

/** Projekt-Editor verworfen: die Befunde der Plugins gelten nicht mehr (die Plugins setzen sie bei Bedarf neu). */
export function dropPluginDiagnostics(repo: string): void {
  for (const k of [...mine.keys()]) {
    const [r, path, plugin] = k.split("\n");
    if (r === repo) setPluginDiagnostics(r, path, plugin, []);
  }
}

const SEV = ["error", "error", "warning", "info", "hint"] as const;
const at = (doc: Text, line: number, ch: number) => {
  if (line >= doc.lines) return doc.length;
  const l = doc.line(line + 1);
  return Math.min(l.to, l.from + ch);
};

/** Befunde der Datei fuer @codemirror/lint, auf den Text umgerechnet. Liest pluginDiags reaktiv. */
export function pluginLint(repo: string, path: string, doc: Text): CmDiagnostic[] {
  return (pluginDiags[`${repo}\n${path}`]?.list ?? []).map((d) => {
    const from = at(doc, d.range.start.line, d.range.start.character);
    return { from, to: Math.max(from, at(doc, d.range.end.line, d.range.end.character)), severity: SEV[d.severity ?? 1] ?? "error", message: d.message, source: d.source };
  });
}
