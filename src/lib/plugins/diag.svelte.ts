// Befunde der Plugins (ctx.editor.setDiagnostics): eine Quelle neben den Language-Servern. Schluessel wie lsp.diags ("<projekt>\n<pfad>").
// Problems-Panel und CodePane lesen `pluginDiags` (reaktiv) und fuegen es mit mergeDiags zu lsp.diags; getDiagnostics (Claude) liest Rust,
// dorthin schickt setPluginDiagnostics dieselben Befunde (plugin_diagnostics, je Plugin und Datei ersetzt).
import { invoke } from "@tauri-apps/api/core";
import type { Diagnostic as CmDiagnostic } from "@codemirror/lint";
import type { Text } from "@codemirror/state";
import type { Diagnostic } from "./atelier-editor";
import { hooks } from "./bus.ts";
import { toLsp } from "./edits.ts";

type Lsp = ReturnType<typeof toLsp>;
/** Befunde je Datei aus allen Plugins zusammen. */
export const pluginDiags = $state<Record<string, { list: Lsp[] }>>({});
/** Je Datei ("<projekt>\n<pfad>") und Plugin der letzte Stand samt Instanz (Aktivierung), die ihn setzte. */
const mine = new Map<string, Map<string, { inst: number; list: Lsp[] }>>();

/** Befunde des Plugins fuer die Datei ersetzen ([] loescht). */
export function setPluginDiagnostics(repo: string, path: string, plugin: string, items: Diagnostic[], inst = 0): void {
  const file = `${repo}\n${path}`;
  const list = items.map((d) => toLsp(d, plugin));
  const by = mine.get(file) ?? new Map<string, { inst: number; list: Lsp[] }>();
  // Leer auf leer (eine Projektpruefung meldet so die meisten Dateien): nichts zu tun, auch nicht in Rust.
  if (!list.length && !by.has(plugin)) return;
  if (list.length) mine.set(file, by.set(plugin, { inst, list }));
  else if (by.delete(plugin) && !by.size) mine.delete(file);
  if (by.size) pluginDiags[file] = { list: [...by.values()].flatMap((e) => e.list) };
  else delete pluginDiags[file];
  told = told.then(() => invoke("plugin_diagnostics", { repo, plugin, path, list: list.map(({ fix: _, ...d }) => d) })).catch(() => {});
}
/** Nacheinander: Tauri ordnet parallele invokes nicht, ein aelterer Stand ueberschriebe sonst den neueren. */
let told: Promise<unknown> = Promise.resolve();

/** Befunde entfernen, die diese Aktivierung des Plugins gesetzt hat (Ausschalten); die einer neueren bleiben. */
export function clearPluginDiagnostics(plugin: string, inst: number): void {
  for (const [file, by] of [...mine]) {
    if (by.get(plugin)?.inst !== inst) continue;
    const [repo, path] = file.split("\n");
    setPluginDiagnostics(repo, path, plugin, []);
  }
}

/** App-Start oder Reload der Webview: Rust haelt noch Befunde der vorigen Sitzung. */
export const resetPluginDiagnostics = (): void => void invoke("plugin_diagnostics_clear").catch(() => {});

/** Projekt-Editor verworfen: die Befunde der Plugins gelten nicht mehr (die Plugins setzen sie bei Bedarf neu). */
export function dropPluginDiagnostics(repo: string): void {
  for (const [file, by] of [...mine]) {
    const [r, path] = file.split("\n");
    if (r === repo) for (const plugin of [...by.keys()]) setPluginDiagnostics(r, path, plugin, []);
  }
  for (const c of projectChecks) delete c.by[repo];
}

// --- Projektpruefungen (ctx.editor.registerProjectCheck) -------------------------------------------------------------

type Answer = { message: string; command?: string } | void;
/** by: Stand je Projekt; ohne Eintrag laeuft die Pruefung, sobald das Probleme-Panel es zeigt. */
export type ProjectCheck = { plugin: string; run: (project: string) => Promise<Answer>; by: Record<string, { busy: boolean; message?: string; command?: string }> };
export const projectChecks = $state<ProjectCheck[]>([]);

export function addProjectCheck(plugin: string, run: ProjectCheck["run"]) {
  projectChecks.push({ plugin, run, by: {} });
  const c = projectChecks[projectChecks.length - 1];
  return {
    refresh: () => {
      c.by = {};
    },
    remove: () => {
      const i = projectChecks.indexOf(c);
      if (i >= 0) projectChecks.splice(i, 1);
    },
  };
}

export async function runProjectCheck(c: ProjectCheck, repo: string): Promise<void> {
  c.by[repo] = { busy: true };
  // Der Proxy, nicht das Literal: daran erkennt sich eine durch refresh() ueberholte Antwort.
  const started = c.by[repo];
  const a = await c.run(repo).catch((e) => console.error(`[${c.plugin}]`, e));
  if (c.by[repo] === started) c.by[repo] = { busy: false, message: a?.message, command: a?.command };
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
    const button = d.fix && hooks.commandButton?.(d.fix.plugin, d.fix.command, repo);
    return {
      from,
      to: Math.max(from, at(doc, d.range.end.line, d.range.end.character)),
      severity: SEV[d.severity ?? 1] ?? "error",
      message: d.message,
      source: d.source,
      actions: button ? [{ name: button.name, apply: (v, pos) => (v.dispatch({ selection: { anchor: pos } }), button.run()) }] : undefined,
    };
  });
}
