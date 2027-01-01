// Laufzeit der Plugin-API v2 (Vertrag: atelier-editor.d.ts): Lazy Activation, ctx, Aufraeumen.
// Ladeweg: Ausloeser (Befehl, Panel sichtbar, onStartup) -> ensureActive -> import(plugin://<id>/<version>/<main>) -> activate(ctx).
// Was ein Plugin ueber ctx anmeldet, steht als Disposable in Running und wird beim Ausschalten (stop) in umgekehrter Reihenfolge entsorgt,
// auch wenn activate wirft. Ein Fehler eines Plugins landet in plugins.notice/status, nie im Aufrufer.
// ctx.editor/cm/fs/process/ui/preview stehen in editorapi.ts und ctxapi.ts. ctx.mcp steht hier (callTool), die Freigabe prueft Rust (plugin_mcp.rs).
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { t } from "../i18n.ts";
import { exts, isOn, loadRepo, setGlobal, setRepo, watchers, type Entry } from "../extensions.svelte.ts";
import { safeMode } from "../safemode.ts";
import { resolve } from "../extensions.logic.ts";
import { registerPanel, unregisterPanel, type Area } from "../dock.ts";
import { peek, pruneViewers, reconcilePanels, resumeViews, revealPanel } from "../editor.svelte.ts";
import { previewUrl } from "../files.ts";
import { hooks } from "./bus.ts";
import { extOf } from "./edits.ts";
import { syncLanguages } from "./declared.ts";
import { panelKey, splitPanelKey } from "./manifest.ts";
import { clearPluginDiagnostics, resetPluginDiagnostics } from "./diag.svelte.ts";
import { allDocs, editorApi, initEditorHooks } from "./editorapi.ts";
import { cmApi, fsApi, previewApi, processApi, registerPage, uiApi } from "./ctxapi.ts";
import { cancelUi } from "./ui.svelte.ts";
import type { Context, ContributedServer, Disposable, Doc, McpApi, Mount, PluginModule, SettingValue, ViewerFile } from "./atelier-editor";

/** Meldungsleiste des Editors (Notice) und Zustand je Plugin fuer Einstellungen › Erweiterungen. */
export const plugins = $state({
  notice: "",
  noticeKind: "error" as "error" | "warning" | "note",
  status: {} as Record<string, { phase: "loading" | "active" | "error"; error?: string }>,
  /** Zaehlt hoch, wenn ein Plugin gestoppt wurde (Update, aus/an): PluginPane haengt seine Panels dann neu ein. */
  gen: {} as Record<string, number>,
});
/** Wie lange activate (samt Laden des Moduls) dauern darf. */
const ACTIVATE_MS = 10_000;
/** Projekt des Editors, der gerade sichtbar ist (EditorView setzt es): Standardziel von reveal und settings ohne project. */
export const current = { repo: null as string | null };

type Running = {
  id: string;
  /** Nummer dieser Aktivierung: Befunde und Dialoge gehoeren der Instanz, nicht nur der ID (bei Updates laeuft die alte noch kurz). */
  inst: number;
  rev: string;
  dead: boolean;
  /** teardown lief schon. */
  torn?: boolean;
  mod?: PluginModule;
  ctx?: Context;
  disposables: Disposable[];
  commands: Map<string, (call: { project?: string }) => unknown>;
  panels: Map<string, Mount>;
  viewers: Map<string, Mount<ViewerFile>>;
  tools: Map<string, Parameters<McpApi["registerTool"]>[1]>;
  /** Offene Aufrufe von Claude: beim Ausschalten sofort mit Fehler beenden. */
  calls: Set<() => void>;
  /** Aufraeumfunktionen der eingehaengten Panels (je Mount eine). */
  mounts: Set<() => void>;
};
/** Code der mitgelieferten Erweiterungen: Teil des App-Builds, jede ein eigener Chunk, geladen erst beim Aktivieren. */
const BUNDLED = import.meta.glob("/src/extensions/*/main.ts") as Record<string, () => Promise<unknown>>;
const running = new Map<string, Running>();
const pending = new Map<string, Promise<Running>>();
/** Plugins, deren onStartup schon lief: nach einem Fehler nicht endlos neu versuchen. */
const startupDone = new Set<string>();
/** Plugins, die wegen einer Sprache schon versucht wurden: nach einem Fehler nicht bei jedem Dokument neu laden. */
const languageTried = new Set<string>();
let loads = 0;
let insts = 0;

/** Aktivierung wurde durch stop() beendet: kein Fehler fuer den User. */
class Stopped extends Error {}
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const fail = (name: string, e: unknown) => {
  plugins.notice = t("Erweiterung „{name}“: {message}", { name, message: msg(e) });
  plugins.noticeKind = "error";
};
const live = () => exts.list.filter((e) => isOn(e) && e.manifest && !e.error);
const coded = () => live().filter((e) => e.manifest!.main);

// --- Befehle und Kuerzel fuer die Befehlspalette ----------------------------------------------------------------------

export type PaletteCommand = { pluginId: string; plugin: string; id: string; title: string };

/** Befehle aller eingeschalteten Erweiterungen mit Code (aus dem Manifest, auch wenn sie noch nicht aktiv sind). */
export const commandList = (): PaletteCommand[] =>
  coded().flatMap((e) => (e.manifest!.contributes.commands ?? []).map((c) => ({ pluginId: e.manifest!.id, plugin: e.manifest!.name, id: c.id, title: c.title })));

/** Projektwerte der Einstellungen (git config) einmal laden, bevor Plugin-Code laeuft: settings.get ist synchron und saehe sie sonst nicht. */
export function needRepo(project: string | null | undefined): Promise<void> | undefined {
  if (!project || exts.repo[project]) return;
  // Ein git-Aufruf je Projekt, auch wenn viele Tabs gleichzeitig laden.
  let p = loading.get(project);
  if (!p) loading.set(project, (p = loadRepo(project).finally(() => loading.delete(project))));
  return p;
}
const loading = new Map<string, Promise<void>>();

/** Befehl ausfuehren; aktiviert das Plugin bei Bedarf. Fehler werden gemeldet, nicht geworfen. */
export async function runCommand(pluginId: string, id: string, project = current.repo): Promise<void> {
  try {
    await needRepo(project);
    const handler = (await ensureActive(pluginId)).commands.get(id);
    if (!handler) throw new Error(t("Befehl „{id}“ ist nicht angemeldet", { id }));
    await handler({ project: project ?? undefined });
  } catch (e) {
    if (e instanceof Stopped) return;
    fail(exts.list.find((x) => x.manifest?.id === pluginId)?.manifest?.name ?? pluginId, e);
  }
}

/** Knopf an einem Befund bzw. an der Meldung einer Projektpruefung. */
export function commandButton(pluginId: string, id: string, project: string): { name: string; run: () => void } | undefined {
  const c = commandList().find((c) => c.pluginId === pluginId && c.id === id);
  return c && { name: c.title, run: () => void runCommand(pluginId, id, project) };
}

/** Befehle und Standard-Kuerzel (contributes.keybindings) der laufenden Erweiterungen fuer die Tastenbelegung. */
export const pluginKeys = () => ({
  commands: commandList().map((c) => ({ id: panelKey(c.pluginId, c.id), title: `${c.plugin}: ${c.title}` })),
  bindings: coded().flatMap((e) => (e.manifest!.contributes.keybindings ?? []).map((k) => ({ command: panelKey(e.manifest!.id, k.command), key: k.key }))),
});

/** Titel und Plugin-Name eines Panels ("plugin:<id>/<panel>"), solange das Plugin eingeschaltet ist. */
export function panelInfo(key: string): { title: string; plugin: string } | null {
  const [pid, id] = splitPanelKey(key) ?? [];
  const m = coded().find((e) => e.manifest!.id === pid)?.manifest;
  const p = m?.contributes.panels?.find((x) => x.id === id);
  return m && p ? { title: p.title, plugin: m.name } : null;
}

// --- Aktivierung -------------------------------------------------------------------------------------------------------

/** URL einer Datei des Plugins: Windows http://plugin.localhost/..., sonst plugin://localhost/...; die Version ist nur Cache-Brecher. */
export const urlOf = (e: Entry, rel: string) => {
  // plugin:// liest aus dem Plugin-Ordner: bei Mitgelieferten waere das ein fremder Ordner gleichen Namens.
  if (e.source === "builtin") throw new Error(t("Mitgelieferte Erweiterungen haben keine Datei-URLs"));
  return `${convertFileSrc("", "plugin")}${encodeURIComponent(e.manifest!.id)}/${encodeURIComponent(`${e.manifest!.version}-${e.rev}`)}/${rel.split("/").map(encodeURIComponent).join("/")}`;
};

/** Plugin laden und activate(ctx) aufrufen (einmal, auch bei gleichzeitigen Aufrufen); wirft bei Fehler, dann bleibt es aus. */
export function ensureActive(id: string): Promise<Running> {
  const have = running.get(id);
  if (have && !pending.has(id)) return Promise.resolve(have);
  const p = pending.get(id);
  if (p) return p;
  const e = coded().find((x) => x.manifest!.id === id);
  if (!e) return Promise.reject(new Error(t("Erweiterung „{id}“ ist nicht eingeschaltet", { id })));
  // Nur das eigene Pending loeschen: stop() kann es ersetzt haben (aus und gleich wieder an).
  const job: Promise<Running> = start(e).finally(() => pending.get(id) === job && pending.delete(id));
  pending.set(id, job);
  return job;
}

async function start(e: Entry): Promise<Running> {
  const m = e.manifest!;
  const r: Running = { id: m.id, inst: ++insts, rev: e.rev ?? "", dead: false, disposables: [], commands: new Map(), panels: new Map(), viewers: new Map(), tools: new Map(), calls: new Set(), mounts: new Set() };
  running.set(m.id, r);
  plugins.status[m.id] = { phase: "loading" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async () => {
      // ?n: jede Aktivierung bekommt ein frisch ausgewertetes Modul (der Browser kann Module sonst nicht verwerfen).
      // Mitgelieferte: main "x.js" ist die Quelle x.ts im Build.
      const mod = (await (e.source === "builtin"
        ? BUNDLED[`/src/extensions/${m.id}/${m.main!.replace(/\.js$/, ".ts")}`]()
        : import(/* @vite-ignore */ `${urlOf(e, m.main!)}?n=${++loads}`))) as PluginModule;
      if (typeof mod.activate !== "function") throw new Error(t("{main} exportiert kein activate", { main: m.main! }));
      await needRepo(current.repo);
      // Waehrend des Ladens ausgeschaltet: Mitgelieferte teilen sich das Modul, das alte activate liefe sonst in den Zustand des neuen.
      if (r.dead) throw new Error(t("abgebrochen"));
      r.mod = mod;
      await mod.activate((r.ctx = makeCtx(r, e)));
    })();
    // Haengt activate, bleibt die App bedienbar: nach der Frist gilt es als gescheitert (ein spaeter Abschluss aendert nichts mehr).
    const limit = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(t("activate antwortet nicht (nach {s} s abgebrochen)", { s: ACTIVATE_MS / 1000 }))), ACTIVATE_MS)));
    work.catch(() => {});
    await Promise.race([work, limit]);
    if (r.dead) throw new Error(t("abgebrochen"));
    plugins.status[m.id] = { phase: "active" };
    return r;
  } catch (err) {
    // Von stop() ausgeschaltet: kein Fehler fuer den User, nur Abbau.
    const stopped = r.dead;
    if (running.get(m.id) === r) running.delete(m.id);
    await teardown(r);
    if (!stopped) {
      plugins.status[m.id] = { phase: "error", error: msg(err) };
      fail(m.name, err);
    }
    throw stopped ? new Stopped(msg(err)) : err;
  } finally {
    clearTimeout(timer);
  }
}

/** deactivate(), dann alle Disposables rueckwaerts, dann die eingehaengten Panels; jeder Fehler wird nur geloggt. */
async function teardown(r: Running) {
  r.dead = true;
  if (r.torn) return;
  r.torn = true;
  for (const c of r.calls) c();
  const safe = async (f: () => unknown) => {
    try {
      await f();
    } catch (e) {
      console.error(`[${r.id}]`, e);
    }
  };
  // Haengt deactivate, bleibt das Plugin nicht ewig halb an.
  if (r.mod) await safe(() => Promise.race([r.mod!.deactivate?.(r.ctx!), new Promise((ok) => setTimeout(ok, 3000))]));
  for (const d of r.disposables.splice(0).reverse()) await safe(() => d.dispose());
  for (const c of [...r.mounts]) await safe(c);
  r.mounts.clear();
  r.commands.clear();
  r.panels.clear();
  r.viewers.clear();
  r.tools.clear();
  // Befunde und offene Dialoge dieser Instanz (CodeMirror-Beitraege haben die Disposables oben schon entfernt).
  clearPluginDiagnostics(r.id, r.inst);
  cancelUi(`${r.id}#${r.inst}`);
}

/**
 * Plugin ausschalten und alles Angemeldete entfernen. Der Zustand wird sofort zurueckgesetzt, sodass ein neuer Ausloeser gleich
 * frisch aktiviert (Update, aus/an). Laeuft activate noch, baut start() nach dessen Ende ab; stop wartet nicht darauf.
 */
export async function stop(id: string) {
  startupDone.delete(id);
  languageTried.delete(id);
  delete plugins.status[id];
  const r = running.get(id);
  const loading = pending.has(id);
  running.delete(id);
  pending.delete(id);
  plugins.gen[id] = (plugins.gen[id] ?? 0) + 1;
  if (!r) return;
  r.dead = true;
  if (!loading) await teardown(r);
}

/** Hoechstlaenge eines Ergebnisses; Rust kuerzt schon ab 80 KB, hier geht es nur um den Weg dorthin. */
const MAX_RESULT = 1_000_000;

/** Werkzeug "<pluginId>__<name>" fuer Claude ausfuehren (Rust hat die Freigabe geprueft); aktiviert das Plugin bei Bedarf. */
export async function callTool(full: string, project: string, args: Record<string, unknown>): Promise<string> {
  const at = full.indexOf("__");
  const [pid, name] = [full.slice(0, at), full.slice(at + 2)];
  // Claude soll dem Nutzer Grund und Stelle nennen koennen.
  const title = () => exts.list.find((e) => e.manifest?.id === pid)?.manifest?.name ?? pid;
  const off = () =>
    new Error(
      safeMode
        ? t("Die Erweiterung {name} läuft im abgesicherten Modus nicht. Der Nutzer kann die App unter Einstellungen › Erweiterungen normal neu starten.", { name: title() })
        : t("Die Erweiterung {name} ist ausgeschaltet (Einstellungen › Erweiterungen).", { name: title() }),
    );
  if (!exts.list.some((e) => e.manifest?.id === pid && isOn(e))) throw off();
  // Projektwerte der Einstellungen wie bei Panels; eine Sitzung ohne Projekt (Home-Ordner) hat keine.
  await needRepo(project);
  const r = await ensureActive(pid).catch((e) => Promise.reject(e instanceof Stopped ? off() : e));
  if (r.dead) throw off();
  const handler = r.tools.get(name);
  if (!handler) throw new Error(t("Werkzeug „{name}“ ist nicht angemeldet", { name }));
  let stopped!: () => void;
  const gone = new Promise<never>((_, no) => (stopped = () => no(off())));
  r.calls.add(stopped);
  try {
    const text: unknown = await Promise.race([handler(args, { project }), gone]);
    if (typeof text !== "string") throw new Error(t("Werkzeug „{name}“ hat keinen Text geliefert", { name }));
    if (text.length > MAX_RESULT) throw new Error(t("Ergebnis von „{name}“ ist zu groß ({n} Zeichen)", { name, n: text.length }));
    return text;
  } finally {
    r.calls.delete(stopped);
  }
}

/** Ansicht (contributes.viewers) eines eingeschalteten Plugins fuer die Datei, nach Endung. */
export function viewerFor(path: string): { pluginId: string; id: string } | null {
  const ext = extOf(path);
  if (!ext) return null;
  for (const e of coded())
    for (const v of e.manifest!.contributes.viewers ?? []) if (v.extensions.includes(ext)) return { pluginId: e.manifest!.id, id: v.id };
  return null;
}

/** Datei in `el` mit dem Viewer einhaengen; v (mtime) wandert als ?v= in die URL. Aktiviert das Plugin bei Bedarf. */
export function mountViewer(path: string, el: HTMLElement, project: string, v: number | null | undefined, onerror: (message: string) => void): () => void {
  const hit = viewerFor(path);
  if (!hit) {
    onerror(t("Keine Ansicht für diese Datei (Erweiterung ausgeschaltet?)"));
    return () => {};
  }
  return mountIn(hit.pluginId, (r) => r.viewers.get(hit.id), t("Ansicht"), hit.id, el, project, { project, path, url: previewUrl(project, path, v ?? undefined) }, onerror);
}

/** Panel ("plugin:<id>/<panel>") in `el` einhaengen; aktiviert das Plugin bei Bedarf. Liefert die Aufraeumfunktion. */
export function mountPanel(key: string, el: HTMLElement, project: string, onerror: (message: string) => void): () => void {
  const [pid, id] = splitPanelKey(key) ?? ["", ""];
  return mountIn(pid, (r) => r.panels.get(id), t("Panel"), id, el, project, { project }, onerror);
}

// info je Aufruf: Panels bekommen { project }, Viewer { project, path, url }.
function mountIn<I extends { project: string }>(
  pid: string,
  pick: (r: Running) => Mount<I> | undefined,
  what: string,
  id: string,
  el: HTMLElement,
  project: string,
  info: I,
  onerror: (message: string) => void,
): () => void {
  let undo: (() => void) | undefined;
  let gone = false;
  (async () => {
    await needRepo(project);
    const r = await ensureActive(pid);
    const mount = pick(r);
    if (gone || r.dead) return;
    if (!mount) throw new Error(t("{what} „{id}“ ist nicht angemeldet", { what, id }));
    let cleanup: (() => void) | undefined;
    const once = () => {
      r.mounts.delete(once);
      const c = cleanup;
      cleanup = undefined;
      try {
        c?.();
      } catch (e) {
        console.error(`[${pid}]`, e);
      }
      el.replaceChildren();
    };
    r.mounts.add(once);
    undo = once;
    cleanup = mount(el, info);
  })().catch((e) => {
    undo?.();
    if (!gone && !(e instanceof Stopped)) onerror(msg(e));
  });
  return () => {
    gone = true;
    undo?.();
  };
}

/** contributes.languageServers der eingeschalteten installierten Erweiterungen (abgesichert: keine, live() ist leer). */
const contributedServers = (): ContributedServer[] =>
  live()
    .filter((e) => e.source === "plugin")
    .sort((a, b) => a.manifest!.id.localeCompare(b.manifest!.id))
    .flatMap((e) => (e.manifest!.contributes.languageServers ?? []).map((s) => ({ ...s, plugin: e.manifest!.id, rev: e.rev ?? "" })));
const serverListeners = new Set<() => void>();
let servedBefore = "";
/** Auch die Dateizuordnung der Sprachen: sie entscheidet, welche Datei zu welchem Server geht. */
function serversChanged() {
  const now = JSON.stringify([contributedServers(), live().flatMap((e) => e.manifest!.contributes.languages ?? [])]);
  if (now === servedBefore) return;
  servedBefore = now;
  for (const f of [...serverListeners]) {
    try {
      f();
    } catch (e) {
      console.error(e);
    }
  }
}

/** Bekannte Panels, Plugin-Zustand und onStartup an die Liste der eingeschalteten Erweiterungen anpassen; mehrfach aufrufbar. */
let declared = new Map<string, Area>();
/** Meldungen an Rust nacheinander: Tauri ordnet parallele invokes nicht. */
let told: Promise<unknown> = Promise.resolve();
function sync() {
  const list = coded();
  const wanted = new Map<string, Area>();
  for (const e of list) for (const p of e.manifest!.contributes.panels ?? []) wanted.set(panelKey(e.manifest!.id, p.id), p.area);
  for (const k of declared.keys()) if (!wanted.has(k)) unregisterPanel(k);
  for (const [k, area] of wanted) registerPanel(k, area);
  declared = wanted;
  // Rust liest Werkzeuge aus dem Plugin-Ordner: nur installierte, sonst gaelte ein gleichnamiger Ordner als an.
  const ids = list.filter((e) => e.source === "plugin").map((e) => e.manifest!.id);
  told = told.then(() => invoke("plugin_mcp_on", { ids })).catch((e) => console.error(e));
  syncLanguages(live(), {
    url: urlOf,
    warn: (e, message) => fail(e.manifest!.name, message),
  });
  serversChanged();
  // Bekannte Panels haben sich geaendert: offene Layouts parken bzw. holen zurueck (ohne Neustart).
  reconcilePanels();
  // Viewer-Tabs ausgeschalteter Erweiterungen schliessen; schon offene Dokumente einer Sprache aktivieren Erweiterungen mit onLanguage.
  pruneViewers();
  for (const d of allDocs()) activateFor(d);
  const revs = new Map(list.map((e) => [e.manifest!.id, e.rev ?? ""]));
  // Ausgeschaltet, entfernt oder durch neue Dateien ersetzt: stoppen (Letzteres startet beim naechsten Ausloeser frisch).
  for (const id of new Set([...running.keys(), ...pending.keys()])) {
    const rev = revs.get(id);
    if (rev === undefined || (running.get(id) && running.get(id)!.rev !== rev)) void stop(id);
  }
  // Fehlerzustand eines ausgeschalteten oder entfernten Plugins nicht stehen lassen.
  for (const id of Object.keys(plugins.status)) if (!revs.has(id)) delete plugins.status[id];
  for (const e of list) {
    const id = e.manifest!.id;
    if (!e.manifest!.activationEvents?.includes("onStartup") || startupDone.has(id)) continue;
    startupDone.add(id);
    // Nach dem ersten Bild, damit ein langsames Plugin den Start nicht bremst.
    setTimeout(() => void ensureActive(id).catch(() => {}), 0);
  }
}

/** onLanguage:<id> (oder eine beigetragene Sprache gleicher ID): die Erweiterung laden, sobald ein passendes Dokument offen ist. */
function activateFor(doc: Doc) {
  let id: string;
  try {
    id = doc.languageId;
  } catch {
    return; // Schon geschlossen.
  }
  for (const e of coded()) {
    const m = e.manifest!;
    if (running.has(m.id) || pending.has(m.id) || languageTried.has(m.id)) continue;
    if (m.activationEvents?.includes(`onLanguage:${id}`) || m.contributes.languages?.some((l) => l.id === id)) {
      languageTried.add(m.id);
      void ensureActive(m.id).catch(() => {});
    }
  }
}

/** Einmal nach initExtensions: hoert auf die Liste und stellt den Anfangszustand her. */
export function initPlugins() {
  // Frueh anmelden: eine Anmeldung, die in einen Reload faellt, kann sonst die neue Seite verdraengen (ctxapi.ts registerPage).
  registerPage().catch(() => {});
  resetPluginDiagnostics();
  initEditorHooks(activateFor);
  hooks.viewerFor = (path) => !!viewerFor(path);
  hooks.commandButton = commandButton;
  // Haengt git, oeffnet der Editor trotzdem: dann gelten anfangs die globalen Werte.
  hooks.ready = (repo) => {
    const p = needRepo(repo);
    return p && Promise.race([p, new Promise<void>((ok) => setTimeout(ok, 1000))]);
  };
  watchers.list.add(sync);
  try {
    sync();
  } finally {
    // Tabs mit Viewer, die beim Wiederherstellen noch keiner kannte (auch wenn sync wirft, sonst hingen sie auf "Laedt").
    resumeViews();
  }
}

// --- ctx -------------------------------------------------------------------------------------------------------------

function makeCtx(r: Running, e: Entry): Context {
  const m = e.manifest!;
  const alive = () => {
    if (r.dead) throw new Error(t("Die Erweiterung ist ausgeschaltet"));
  };
  const own = (undo: () => void): Disposable => {
    let done = false;
    const d: Disposable = {
      dispose() {
        if (done) return;
        done = true;
        const i = r.disposables.indexOf(d);
        if (i >= 0) r.disposables.splice(i, 1);
        undo();
      },
    };
    r.disposables.push(d);
    return d;
  };
  // Nur Projekte mit offenem Editor (Vertrag InProject); sonst koennte settings.set(scope repo) in beliebige git configs schreiben.
  const project = (opts?: { project?: string }) => {
    const p = opts?.project ?? current.repo;
    if (!p || !peek(p)) throw new Error(t("Kein Editor offen"));
    return p;
  };
  const decl = <T extends { id?: string; key?: string }>(list: T[] | undefined, id: string, what: string) => {
    const d = list?.find((x) => (x.id ?? x.key) === id);
    if (!d) throw new Error(t("{what} „{id}“ steht nicht im Manifest (contributes)", { what, id }));
    return d;
  };
  const kv = (p: string) => {
    const k = `plugin-kv:${m.id}:${p}`;
    const read = (): Record<string, unknown> => {
      try {
        return JSON.parse(localStorage.getItem(k) ?? "{}") ?? {};
      } catch {
        return {};
      }
    };
    return {
      get: async (key: string) => read()[key] as never,
      set: async (key: string, v: unknown) => {
        const o = read();
        if (v === undefined) delete o[key];
        else o[key] = v;
        localStorage.setItem(k, JSON.stringify(o));
      },
    };
  };
  return {
    plugin: { id: m.id, version: m.version, dataDir: e.dataDir ?? "", url: (rel: string) => urlOf(e, rel) },
    commands: {
      register(id, handler) {
        alive();
        decl(m.contributes.commands, id, t("Befehl"));
        r.commands.set(id, handler);
        return own(() => r.commands.delete(id));
      },
    },
    panels: {
      register(id, mount) {
        alive();
        decl(m.contributes.panels, id, t("Panel"));
        r.panels.set(id, mount);
        return own(() => r.panels.delete(id));
      },
      reveal(id, opts) {
        alive();
        const repo = project(opts);
        revealPanel(repo, panelKey(m.id, id), decl(m.contributes.panels, id, t("Panel")).area);
      },
    },
    settings: {
      get: (key, opts) => {
        decl(m.contributes.settings, key, t("Einstellung"));
        const p = opts?.project ? project(opts) : (current.repo ?? undefined);
        return resolve(m.contributes.settings, exts.settings[m.id] ?? {}, p ? (exts.repo[p]?.[m.id] ?? {}) : {})[key] as never;
      },
      set: async (key, value, opts) => {
        alive();
        const d = decl(m.contributes.settings, key, t("Einstellung"));
        if (opts?.scope === "repo") {
          if (d.scope !== "repo") throw new Error(t("Einstellung „{key}“ gilt nur global", { key }));
          return setRepo(project(opts), m.id, key, value === undefined ? null : String(value));
        }
        setGlobal(m.id, key, (value as SettingValue | undefined) ?? "");
      },
      onDidChange: (listener) => {
        alive();
        const f = (id: string, key: string, repo?: string) => id === m.id && listener({ key, project: repo });
        watchers.setting.add(f);
        return own(() => watchers.setting.delete(f));
      },
    },
    // Im localStorage je Plugin und Projekt (wie das Layout des Editors); ohne Rust.
    // Nennt der Aufruf das Projekt, braucht es keinen offenen Editor: ein Werkzeug liest auch, waehrend nur Claude offen ist.
    storage: { project: (opts) => kv(opts?.project || project()) },
    ui: uiApi(`${m.id}#${r.inst}`, alive, own, (message, kind = "info") => {
      plugins.notice = message;
      plugins.noticeKind = kind === "info" ? "note" : kind;
    }),
    editor: {
      ...editorApi({ own, alive, project, current: () => current.repo, plugin: m.id, inst: r.inst, command: (id) => void decl(m.contributes.commands, id, t("Befehl")) }),
      registerViewer(id, mount) {
        alive();
        decl(m.contributes.viewers, id, t("Ansicht"));
        r.viewers.set(id, mount);
        return own(() => r.viewers.delete(id));
      },
    },
    fs: fsApi({ alive, project }),
    cm: cmApi({ alive, project }, m.id, own, (id) => decl(m.contributes.languages, id, t("Sprache")), () => fail(m.name, t("CodeMirror ist mitgebündelt und wirkt deshalb nicht. Nimm die Module aus ctx.cm."))),
    preview: previewApi({ alive, project }),
    process: {
      ...processApi({ alive, project }, m.id, own),
      // Keine Grenze (die Seite teilt sich den Realm, die Freigabe prueft Rust), nur der Vertrag: allein "lsp" startet fremde Server.
      ...(e.source !== "builtin" || m.id !== "lsp" ? { spawnServer: async () => Promise.reject(new Error(t("Nur die mitgelieferte Erweiterung „Language-Server“ startet Server anderer Erweiterungen"))) } : {}),
      servers: contributedServers,
      onDidChangeServers: (listener) => {
        alive();
        const f = () => listener();
        serverListeners.add(f);
        return own(() => serverListeners.delete(f));
      },
    },
    mcp: {
      registerTool(name, handler) {
        alive();
        // Claudes "lsp" steht mit festem Schema in ide.rs, nicht im Manifest; nur die mitgelieferte darf es beantworten.
        const internal = e.source === "builtin" && m.id === "lsp" && name === "lsp";
        if (!internal && !m.contributes.mcpTools?.some((x) => x.name === name)) throw new Error(t("{what} „{id}“ steht nicht im Manifest (contributes)", { what: t("Werkzeug"), id: name }));
        r.tools.set(name, handler);
        return own(() => r.tools.delete(name));
      },
    },
  };
}
