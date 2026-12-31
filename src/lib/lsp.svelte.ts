// Language-Server im Editor: ein LSPClient (@codemirror/lsp-client) je (Projekt, Server), der Prozess laeuft in
// src-tauri/src/lsp.rs. Modul-Store statt Komponente: Dock baut CodePane bei jedem Tabwechsel neu auf, Server und
// beim Server geoeffnete Dokumente bleiben. didClose erst, wenn der Tab zugeht (closed) oder das Projekt (stop).
import { t } from "./i18n.ts";
import { Channel, invoke } from "@tauri-apps/api/core";
import { appDataDir, join } from "@tauri-apps/api/path";
import { tick } from "svelte";
import { ChangeSet, Text, type Extension } from "@codemirror/state";
import { EditorView, hoverTooltip, keymap, showDialog, type Command } from "@codemirror/view";
import { getIndentUnit, indentUnit } from "@codemirror/language";
import { forEachDiagnostic, type Diagnostic } from "@codemirror/lint";
import {
  LSPClient,
  LSPPlugin,
  Workspace,
  findReferencesKeymap,
  formatKeymap,
  jumpToDefinitionKeymap,
  serverCompletion,
  serverDiagnostics,
  signatureHelp,
  type Transport,
  type WorkspaceFile,
  type WorkspaceMapping,
} from "@codemirror/lsp-client";
import DOMPurify from "dompurify";
import { fs } from "./files.ts";
import { editor, open, peek, poll, save, setText } from "./editor.svelte.ts";
import { inlayHints, refreshInlay } from "./components/editor/inlay.svelte.ts";
import { lspNav, showPick } from "./components/editor/nav.ts";
import { peek as peekDef } from "./components/editor/peek.ts";
import { codeLens, refreshLens } from "./components/editor/codeLens.svelte.ts";
import { docHighlight } from "./components/editor/docHighlight.ts";
import { lspFolding } from "./components/editor/lspFold.ts";
import { breadcrumbs } from "./components/editor/breadcrumbs.ts";
import { semanticTokens } from "./components/editor/semantic.ts";
import { linkedEditing } from "./components/editor/linked.ts";
import { initOptions, SETTINGS } from "./inlay.logic.ts";
import { applyEdits, core, editsOf, fileUri, flatSymbols, projectScan, renameSummary, serverFor, uriPath, type Edit, type LspPos, type Sym, type TextEdit } from "./lsp.logic.ts";
import { confirm } from "./confirm.svelte.ts";
import { exts, isOn, watchers } from "./extensions.svelte.ts";
import { safeMode } from "./safemode.ts";
import { toLocs, uniqueLocs, type Loc, type LspRange } from "./nav.logic.ts";

type Out = { t: "msg"; m: string } | { t: "exit"; code: number | null; err: string };
export type LspDiag = { range: { start: LspPos; end: LspPos }; severity?: number; message: string; source?: string };

/**
 * diags: je repo+"\n"+path die zuletzt gemeldeten Befunde samt Text, auf den sie sich beziehen (null = unbekannt).
 * status: je repo+"\n"+server Startfehler/Absturz
 * (bleibt bis "Erneut versuchen"; "" = ausgeblendet, Server bleibt trotzdem aus). gen: zaehlt bei Absturz/Neustart hoch, damit offene Editoren neu anbinden.
 */
export const lsp = $state<{
  diags: Record<string, { doc: Text | null; list: LspDiag[] }>;
  status: Record<string, string>;
  gen: Record<string, number>;
  /** Projektweite Pruefung je repo: laeuft (true) bzw. fertig mit Zahl nicht geoeffneter Dateien ueber SCAN_MAX. */
  scan: Record<string, { busy: boolean; capped: number }>;
}>({ diags: {}, status: {}, gen: {}, scan: {} });
const k = (repo: string, x: string) => `${repo}\n${x}`;

/** mtime: nur bei im Hintergrund geoeffneten Dateien (projektweite Probleme), zum Abgleich mit der Platte. */
type File = WorkspaceFile & { path: string; view: EditorView | null; stale: boolean; pending?: Text; mtime?: number };

// Uebergang bis Schritt 6.8: Ist die Erweiterung "lsp" an, ruht dieser Client; auch bis ihre Liste geladen ist (sonst starteten beim
// App-Start erst die alten Server) und abgesichert (dort laufen keine Language-Server). Liest exts, ist in $derived also reaktiv.
core.off = () => {
  const e = exts.list.find((x) => x.source === "builtin" && x.manifest?.id === "lsp");
  return safeMode || !e || isOn(e);
};
watchers.list.add(() => {
  if (core.off()) for (const repo of new Set([...clients.keys()].map((key) => key.split("\n")[0]))) void stop(repo);
});

/** Dokumente leben hier, nicht an der View: eine abgebaute View schliesst sie beim Server nicht. */
class StoreWorkspace extends Workspace {
  files: File[] = [];

  constructor(
    client: LSPClient,
    readonly repo: string,
  ) {
    super(client);
  }

  byPath(path: string) {
    return this.files.find((f) => f.path === path) ?? null;
  }

  // Server kodieren URIs teils anders (c%3A): ueber den Pfad vergleichen.
  getFile(uri: string) {
    const p = uriPath(this.repo, uri);
    return p === null ? null : this.byPath(p);
  }

  openFile(uri: string, languageId: string, view: EditorView) {
    const f = this.getFile(uri);
    if (f) {
      f.view = view;
      // Neue View aus einem Snapshot: ihr Plugin kennt nur Aenderungen ab jetzt, darum einmal ganz senden.
      if (!view.state.doc.eq(f.doc)) f.stale = true;
      return;
    }
    const path = uriPath(this.repo, uri);
    if (path === null) return;
    const file: File = {
      uri,
      path,
      languageId,
      version: 0,
      doc: view.state.doc,
      view,
      stale: false,
      getView: () => file.view,
    };
    this.files.push(file);
    this.client.didOpen(file);
  }

  /** Ohne Editor oeffnen, damit der Server die Datei prueft (projektweite Probleme). */
  openBackground(path: string, text: string, mtime: number) {
    if (this.byPath(path)) return;
    const file: File = {
      uri: fileUri(this.repo, path),
      path,
      languageId: serverFor(path)?.languageId ?? "",
      version: 0,
      doc: Text.of(text.split("\n")),
      view: null,
      stale: false,
      mtime,
      getView: () => file.view,
    };
    this.files.push(file);
    this.client.didOpen(file);
  }

  closeFile(uri: string, view: EditorView) {
    const f = this.getFile(uri);
    if (!f || f.view !== view) return;
    f.view = null;
    // Ungesendete Tastendruecke sterben mit dem Plugin: Stand merken und gleich nachreichen.
    if (!view.state.doc.eq(f.doc)) {
      f.pending = view.state.doc;
      f.stale = true;
      queueMicrotask(() => this.client.sync());
    }
  }

  syncFiles() {
    const out = [];
    for (const f of this.files) {
      const plugin = f.view && LSPPlugin.get(f.view);
      let cur: Text;
      let changes: ChangeSet;
      if (f.stale) {
        cur = f.view ? f.view.state.doc : (f.pending ?? f.doc);
        changes = ChangeSet.of({ from: 0, to: f.doc.length, insert: cur }, f.doc.length);
        // Sonst gingen die Aenderungen des Plugins beim naechsten Sync ein zweites Mal raus.
        plugin?.clear();
        f.stale = false;
        f.pending = undefined;
        if (cur.eq(f.doc)) continue;
      } else if (plugin && !plugin.unsyncedChanges.empty) {
        cur = f.view!.state.doc;
        changes = plugin.unsyncedChanges;
        plugin.clear();
      } else continue;
      out.push({ file: f, prevDoc: f.doc, changes });
      f.doc = cur;
      f.version++;
    }
    return out;
  }

  /** Fuer Referenzen in nicht geoeffneten Dateien: von der Platte lesen. */
  async requestFile(uri: string): Promise<WorkspaceFile | null> {
    const f = this.getFile(uri);
    if (f) return f;
    const path = uriPath(this.repo, uri);
    if (path === null) return null;
    try {
      const t = await fs.read(this.repo, path);
      return {
        uri,
        languageId: serverFor(path)?.languageId ?? "",
        version: 0,
        doc: Text.of(t.content.split("\n")),
        getView: () => null,
      };
    } catch {
      return null;
    }
  }

  /** Gehe zu Definition/Referenz in anderer Datei: Tab oeffnen und warten, bis dessen Editor angebunden ist. */
  async displayFile(uri: string): Promise<EditorView | null> {
    const path = uriPath(this.repo, uri);
    if (path === null) return null;
    await open(this.repo, path);
    for (let i = 0; i < 180; i++) {
      const v = this.byPath(path)?.view;
      if (v) return v;
      await new Promise((r) => requestAnimationFrame(r));
    }
    return null;
  }

  close(path: string) {
    const f = this.byPath(path);
    if (!f) return;
    this.files = this.files.filter((x) => x !== f);
    this.client.didClose(f.uri);
  }
}

type Conn = { client: LSPClient; ws: StoreWorkspace; exts: Map<string, Extension> };
const clients = new Map<string, Promise<Conn | null>>();
/** Von stop() verworfen, waehrend lsp_start noch lief. */
const aborted = new WeakSet<Promise<Conn | null>>();

// lsp-client meldet Pull-Diagnostics an (textDocument.diagnostic), fragt aber nie: rust-analyzer & Co. schicken
// dann keine Diagnostics beim Tippen. Gilt fuer @codemirror/lsp-client 6.3.0, bei Updates pruefen.
const INIT = /^\{"jsonrpc":"2\.0","id":\d+,"method":"initialize",/;

type Marked = string | { language: string; value: string };
type Hover = { contents: Marked | Marked[] | { kind: "markdown" | "plaintext"; value: string }; range?: { start: LspPos; end: LspPos } };
const markdown = (m: Marked) => (typeof m === "string" ? m : "```" + m.language + "\n" + m.value + "\n```");

// hoverTooltips() of lsp-client anchors at the pointer when the server sends no range (csharp-ls): every move
// across the word then reopens the tooltip a bit further along. Fall back to the word under the pointer.
const hover = hoverTooltip(
  async (view, pos) => {
    const plugin = LSPPlugin.get(view);
    if (!plugin?.client.serverCapabilities?.hoverProvider) return null;
    plugin.client.sync();
    const res = await plugin.client.request<{ position: LspPos; textDocument: { uri: string } }, Hover | null>("textDocument/hover", {
      position: plugin.toPosition(pos),
      textDocument: { uri: plugin.uri },
    });
    if (!res?.contents || (Array.isArray(res.contents) && !res.contents.length)) return null;
    const word = view.state.wordAt(pos);
    const { contents: c, range } = res;
    const html = Array.isArray(c)
      ? c.map((m) => plugin.docToHTML(markdown(m), "markdown")).join("<br>")
      : typeof c === "string" || "language" in c
        ? plugin.docToHTML(markdown(c), "markdown")
        : plugin.docToHTML(c);
    return {
      pos: range ? plugin.fromPosition(range.start) : (word?.from ?? pos),
      end: range ? plugin.fromPosition(range.end) : (word?.to ?? pos),
      above: true,
      create() {
        const dom = document.createElement("div");
        dom.className = "cm-lsp-hover-tooltip cm-lsp-documentation";
        dom.innerHTML = html;
        return { dom };
      },
    };
  },
  { hideOn: (tr) => tr.docChanged },
);

function connect(repo: string, server: string): Promise<Conn | null> {
  const key = k(repo, server);
  const handlers = new Set<(m: string) => void>();
  let conn: Conn | null = null;
  // Tauri garantiert keine Reihenfolge zwischen einzelnen invokes: didChange muss in Reihenfolge ankommen.
  let q: Promise<unknown> = Promise.resolve();
  const transport: Transport = {
    send(m) {
      if (INIT.test(m)) {
        const msg = JSON.parse(m);
        delete msg.params?.capabilities?.textDocument?.diagnostic;
        m = JSON.stringify(msg);
      }
      q = q.then(() => invoke("lsp_send", { repo, server, msg: m })).catch(() => {});
    },
    subscribe: (h) => void handlers.add(h),
    unsubscribe: (h) => void handlers.delete(h),
  };
  const ch = new Channel<Out>();
  const mine = () => clients.get(key) === p;
  const dropped = () => aborted.has(p);
  const p: Promise<Conn | null> = (async () => {
    ch.onmessage = (o) => {
      if (o.t === "msg") {
        // Server-Anfrage, die lsp-client mit MethodNotFound beantworten wuerde (Quick-Fixes ueber Commands).
        if (conn && o.m.includes('"workspace/applyEdit"')) {
          const r = JSON.parse(o.m);
          if (r.method === "workspace/applyEdit" && "id" in r) return void serverEdit(conn, transport, r.id, r.params.edit);
        }
        // Code Vision like inlay hints: answer, then every editor of this server asks again.
        if (conn && o.m.includes('"workspace/codeLens/refresh"')) {
          transport.send(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(o.m).id, result: null }));
          for (const f of conn.ws.files) f.view?.dispatch({ effects: refreshLens.of(null) });
          return;
        }
        if (conn && o.m.includes('"workspace/inlayHint/refresh"')) {
          transport.send(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(o.m).id, result: null }));
          for (const f of conn.ws.files) f.view?.dispatch({ effects: refreshInlay.of(null) });
          return;
        }
        for (const h of handlers) h(o.m);
        return;
      }
      // Exit eines alten Prozesses nach "Erneut versuchen" betrifft den neuen nicht.
      if (!mine()) return;
      clients.delete(key);
      conns.delete(key);
      conn?.client.disconnect();
      lsp.status[key] = o.err;
      lsp.gen[key] = (lsp.gen[key] ?? 0) + 1;
      clearDiags(repo, server);
    };
    // Folder of the app-installed servers (lsp.rs: app_data_dir/lsp); read before the start so no await sits between mine() and the client.
    const lspDir = await join(await appDataDir(), "lsp");
    try {
      await invoke("lsp_start", { repo, server, on: ch });
    } catch (e) {
      lsp.status[key] = String(e);
      return null;
    }
    // Schon beendet (Exit vor der Antwort) oder Projekt geschlossen: keinen Client an einen toten Prozess haengen.
    if (!mine()) {
      // stop() kam vor dem Start an: der Prozess liefe verwaist weiter. Ein neuerer Client hat ihn schon ersetzt.
      if (dropped() && !clients.has(key)) void invoke("lsp_stop", { repo, server }).catch(() => {});
      return null;
    }
    const client: LSPClient = new LSPClient({
      rootUri: fileUri(repo, ""),
      workspace: (c) => new StoreWorkspace(c, repo),
      // Erste Antworten grosser Server (rust-analyzer beim Indexieren) dauern.
      timeout: 15000,
      initializationOptions: initOptions(server, lspDir),
      // Hover-Markdown landet per innerHTML in der Webview.
      sanitizeHTML: (h) => DOMPurify.sanitize(h),
      notificationHandlers: {
        "textDocument/publishDiagnostics": (_, params): boolean => (setDiags(repo, ws(), params), true),
      },
      extensions: [
        serverCompletion(),
        hover,
        signatureHelp(),
        // Nur wegen des automatischen Syncs nach 500 ms; Diagnostics zeichnet CodePane (lspDiagnostics).
        serverDiagnostics(),
        // F2 selbst: renameKeymap der Bibliothek liesse nicht geoeffnete Dateien still aus.
        keymap.of([
          ...formatKeymap,
          ...jumpToDefinitionKeymap,
          ...findReferencesKeymap,
          { key: "F2", run: renameCmd, preventDefault: true },
          { key: "Alt-Enter", run: actionsCmd, preventDefault: true },
          { key: "Mod-.", run: actionsCmd, preventDefault: true },
        ]),
        lspNav,
        peekDef,
        inlayHints,
        codeLens,
        docHighlight,
        lspFolding,
        breadcrumbs,
        semanticTokens,
        linkedEditing,
        { clientCapabilities: ACTION_CAPS },
      ],
    });
    const ws = (): StoreWorkspace => client.workspace as StoreWorkspace;
    conn = { client, ws: ws(), exts: new Map() };
    client.connect(transport);
    // Settings some servers only take this way (Code Vision of typescript/svelte).
    const settings = SETTINGS[server];
    if (settings) void client.initializing.then(() => client.notification("workspace/didChangeConfiguration", { settings }));
    return conn;
  })();
  clients.set(key, p);
  return p;
}

function setDiags(
  repo: string,
  ws: StoreWorkspace,
  p: { uri: string; version?: number | null; diagnostics: LspDiag[] },
) {
  const path = uriPath(repo, p.uri);
  if (path === null) return;
  const f = ws.getFile(p.uri);
  // Zu einem aelteren Stand als dem gesendeten: gleich kommt ein neuerer.
  if (p.version != null && f && p.version !== f.version) return;
  if (p.diagnostics.length) lsp.diags[k(repo, path)] = { doc: f?.doc ?? null, list: p.diagnostics };
  else delete lsp.diags[k(repo, path)];
}

function clearDiags(repo: string, server?: string) {
  for (const key of Object.keys(lsp.diags)) {
    const [r, path] = key.split("\n");
    if (r === repo && (!server || serverFor(path)?.server === server)) delete lsp.diags[key];
  }
}

/**
 * Extension fuer den Editor der Datei, oder null (keine Freigabe, kein Server fuer die Endung, Start fehlgeschlagen).
 * Pro Datei dieselbe Extension: ein wiederhergestellter Snapshot enthaelt sie schon, CodePane rekonfiguriert dann nicht.
 */
export async function attach(repo: string, path: string): Promise<Extension | null> {
  const sv = serverFor(path);
  if (!sv || !peek(repo)?.lsp) return null;
  const key = k(repo, sv.server);
  // Nach Absturz/Startfehler kein stiller Neustart: erst "Erneut versuchen".
  if (key in lsp.status) return null;
  const conn = await (clients.get(key) ?? connect(repo, sv.server));
  if (!conn) return null;
  let ext = conn.exts.get(path);
  if (!ext) {
    ext = conn.client.plugin(fileUri(repo, path), sv.languageId);
    conn.exts.set(path, ext);
  }
  return ext;
}

/** Banner "Erneut versuchen": Status weg, offene Editoren binden neu an (startet den Server). */
export function retry(repo: string, server: string) {
  const key = k(repo, server);
  clients.delete(key);
  delete lsp.status[key];
  lsp.gen[key] = (lsp.gen[key] ?? 0) + 1;
  // Neuer Prozess kennt die Hintergrund-Dateien nicht: projektweite Pruefung neu anstossen.
  if (scans.has(repo)) void scanProject(repo);
}

/** Banner ausblenden; der Server bleibt aus, bis "Erneut versuchen" oder das Projekt neu geoeffnet wird. */
export function dismiss(repo: string, server: string) {
  lsp.status[k(repo, server)] = "";
}

async function connOf(repo: string, path: string): Promise<Conn | null> {
  const sv = serverFor(path);
  return sv ? ((await clients.get(k(repo, sv.server))) ?? null) : null;
}

/**
 * Datei wurde gespeichert oder von der Platte nachgeladen (z. B. nach einem Edit von Claude): Stand senden, didSave.
 * Nach tick(): CodePane spielt neuen Text per Effect ein, erst danach kennt das Plugin die Aenderung.
 */
export async function disk(repo: string, path: string) {
  await tick();
  const conn = await connOf(repo, path);
  const f = conn?.ws.byPath(path);
  if (!conn || !f) return;
  if (!f.view) {
    const text = peek(repo)?.files[path]?.text;
    if (text !== undefined) {
      f.pending = Text.of(text.split("\n"));
      f.stale = true;
    }
  }
  conn.client.sync();
  conn.client.notification("textDocument/didSave", { textDocument: { uri: f.uri } });
}

/**
 * Format on save: textDocument/formatting for the file's open editor, applied as one undoable change.
 * Only via a running server, never starts one; after 2 s, on any error or if typed meanwhile the text stays as is.
 */
export async function formatFile(repo: string, path: string): Promise<void> {
  if (!peek(repo)?.lsp) return;
  const ask = async () => {
    const view = (await connOf(repo, path))?.ws.byPath(path)?.view;
    const plugin = view && LSPPlugin.get(view);
    if (!view || !plugin?.client.serverCapabilities?.documentFormattingProvider) return null;
    plugin.client.sync();
    const doc = view.state.doc;
    const edits = await plugin.client.request<unknown, { range: { start: LspPos; end: LspPos }; newText: string }[] | null>("textDocument/formatting", {
      textDocument: { uri: plugin.uri },
      options: { tabSize: getIndentUnit(view.state), insertSpaces: !view.state.facet(indentUnit).includes("\t") },
    });
    return { view, plugin, doc, edits };
  };
  const r = await Promise.race([ask().catch(() => null), new Promise<null>((done) => setTimeout(() => done(null), 2000))]);
  if (!r?.edits?.length || !r.view.state.doc.eq(r.doc)) return;
  const { view, plugin, doc } = r;
  view.dispatch({
    changes: r.edits.map((e) => ({ from: plugin.fromPosition(e.range.start, doc), to: plugin.fromPosition(e.range.end, doc), insert: e.newText })),
    userEvent: "format",
  });
}

/** Tab geschlossen bzw. Datei umbenannt/geloescht: beim Server schliessen, Befunde weg. */
export function closed(repo: string, path: string) {
  // Projektweite Pruefung: Datei bleibt beim Server offen, mit dem Stand der Platte (Puffer evtl. verworfen).
  const f = scans.has(repo) ? scanned(repo, path) : undefined;
  if (f) {
    f.mtime = -1;
    return;
  }
  delete lsp.diags[k(repo, path)];
  void connOf(repo, path).then((c) => {
    c?.ws.close(path);
    c?.exts.delete(path);
  });
}

// ---------- Projektweite Probleme ----------

/** Repos mit projektweiter Pruefung; Wert = Timer des Platten-Abgleichs. */
const scans = new Map<string, ReturnType<typeof setInterval>>();
/** Server-Verbindungen, deren Dateien im Hintergrund offen sind (ohne Abwarten, nur bereits verbundene). */
const conns: Map<string, Conn> = new Map();

function scanned(repo: string, path: string): File | undefined {
  const sv = serverFor(path);
  const f = sv ? conns.get(k(repo, sv.server))?.ws.byPath(path) : null;
  return f && f.mtime !== undefined ? f : undefined;
}

/**
 * Alle Dateien des Projekts pruefen lassen: Server starten, unterstuetzte Dateien ohne Editor oeffnen, danach alle 3 s
 * per fs_stat mit der Platte abgleichen (Edits von Claude, git checkout). Erneuter Aufruf nimmt neue Dateien mit.
 */
export async function scanProject(repo: string): Promise<void> {
  if (core.off() || !peek(repo)?.lsp || lsp.scan[repo]?.busy) return;
  lsp.scan[repo] = { busy: true, capped: 0 };
  try {
    const plan = projectScan(await fs.files(repo));
    const servers = [...new Set([...plan.start, ...plan.open.map((f) => serverFor(f)!.server)])];
    for (const server of servers) {
      const key = k(repo, server);
      if (key in lsp.status) continue;
      const c = await (clients.get(key) ?? connect(repo, server));
      if (c) conns.set(key, c);
    }
    for (const path of plan.open) {
      const c = conns.get(k(repo, serverFor(path)!.server));
      if (!c || c.ws.byPath(path)) continue;
      const t = await fs.read(repo, path).catch(() => null);
      if (t && peek(repo)?.lsp) c.ws.openBackground(path, t.content, t.mtime);
    }
    lsp.scan[repo] = { busy: false, capped: plan.capped };
    if (!scans.has(repo)) scans.set(repo, setInterval(() => void refresh(repo), 3000));
  } catch {
    delete lsp.scan[repo];
  }
}

/** Hintergrund-Dateien mit der Platte abgleichen: geaendert neu einlesen, geloescht schliessen. */
async function refresh(repo: string) {
  // Im Hintergrund nicht pollen (Windows: fs_stat auf tausende Dateien kostet mit Defender spuerbar); beim Zurueckkehren holt der naechste Takt nach.
  if (!document.hasFocus()) return;
  for (const [key, c] of conns) {
    if (!key.startsWith(k(repo, ""))) continue;
    const bg = c.ws.files.filter((f) => f.mtime !== undefined && !f.view);
    if (!bg.length) continue;
    const times = await fs.stat(repo, bg.map((f) => f.path)).catch(() => null);
    if (!times) continue;
    let dirty = false;
    for (const [i, f] of bg.entries()) {
      const m = times[i];
      if (m === null) {
        c.ws.close(f.path);
        delete lsp.diags[k(repo, f.path)];
      } else if (m !== f.mtime) {
        const t = await fs.read(repo, f.path).catch(() => null);
        if (!t) continue;
        f.mtime = t.mtime;
        f.pending = Text.of(t.content.split("\n"));
        f.stale = true;
        dirty = true;
      }
    }
    if (dirty) c.client.sync();
  }
}

/** Projekt geschlossen: alle Server des Projekts beenden. Erfuellt, wenn die Prozesse beendet sind. */
export function stop(repo: string): Promise<unknown> {
  clearInterval(scans.get(repo));
  scans.delete(repo);
  delete lsp.scan[repo];
  for (const key of [...conns.keys()]) if (key.startsWith(k(repo, ""))) conns.delete(key);
  const done = [];
  for (const [key, p] of [...clients]) {
    const [r, server] = key.split("\n");
    if (r !== repo) continue;
    clients.delete(key);
    aborted.add(p);
    void p.then((c) => c?.client.disconnect());
    done.push(invoke("lsp_stop", { repo, server }).catch(() => {}));
  }
  clearDiags(repo);
  for (const key of Object.keys(lsp.status)) if (key.startsWith(k(repo, ""))) delete lsp.status[key];
  return Promise.all(done);
}

const SEV = ["error", "error", "warning", "info", "hint"] as const;
// Von lspDiagnostics erzeugt: so findet es seine Befunde im Lint-State wieder.
const ours = new WeakSet<Diagnostic>();

/** Befunde der Datei fuer setDiagnostics, auf den aktuellen Text umgerechnet. Liest lsp.diags reaktiv. */
export function lspDiagnostics(repo: string, path: string, view: EditorView): Diagnostic[] {
  const e = lsp.diags[k(repo, path)];
  if (!e) return [];
  const plugin = LSPPlugin.get(view);
  // Seit dem Empfang synchronisiert: syncedDoc passt nicht mehr, die von CodeMirror mitgefuehrten Positionen behalten.
  if (plugin && e.doc && e.doc !== plugin.syncedDoc && !e.doc.eq(plugin.syncedDoc)) {
    const kept: Diagnostic[] = [];
    forEachDiagnostic(view.state, (d, from, to) => void (ours.has(d) && kept.push({ ...d, from, to })));
    for (const d of kept) ours.add(d);
    return kept;
  }
  const len = view.state.doc.length;
  // Positionen beziehen sich auf den zuletzt gesendeten Stand, getippt wurde evtl. schon weiter.
  const at = (p: LspPos) => {
    if (!plugin) return Math.min(off(view.state.doc, p), len);
    return Math.min(plugin.unsyncedChanges.mapPos(off(plugin.syncedDoc, p)), len);
  };
  return e.list.map((d) => {
    const x: Diagnostic = {
      from: at(d.range.start),
      to: Math.max(at(d.range.start), at(d.range.end)),
      severity: SEV[d.severity ?? 1] ?? "error",
      message: d.message,
      source: d.source,
    };
    if (plugin?.client.serverCapabilities?.codeActionProvider) {
      x.actions = [{ name: t("Beheben …"), apply: (v, from) => (v.dispatch({ selection: { anchor: from } }), void actionsCmd(v)) }];
    }
    ours.add(x);
    return x;
  });
}

function off(doc: Text, p: LspPos) {
  if (p.line >= doc.lines) return doc.length;
  const l = doc.line(p.line + 1);
  return Math.min(l.to, l.from + p.character);
}

// ---------- Symbolsuche (QuickOpen @ und #) ----------

export type SymHit = { path: string; name: string; container: string; line: number; col: number };

function hits(repo: string, syms: Sym[], path?: string): SymHit[] {
  return syms.flatMap((s) => {
    const p = s.uri ? uriPath(repo, s.uri) : path;
    return p ? [{ path: p, name: s.name, container: s.container, line: s.at.line + 1, col: s.at.character }] : [];
  });
}

/** Symbole der Datei; nur ueber einen laufenden Server, bei dem sie geoeffnet ist (startet keinen). */
export async function documentSymbols(repo: string, path: string): Promise<SymHit[]> {
  const conn = await connOf(repo, path);
  const f = conn?.ws.byPath(path);
  if (!conn || !f || conn.client.serverCapabilities?.documentSymbolProvider === false) return [];
  conn.client.sync();
  const res = await conn.client.request<unknown, Parameters<typeof flatSymbols>[0]>("textDocument/documentSymbol", {
    textDocument: { uri: f.uri },
  });
  return hits(repo, flatSymbols(res), path);
}

/** Symbole im Projekt ueber alle laufenden Server; Treffer ausserhalb des Projekts fallen weg. */
export async function workspaceSymbols(repo: string, query: string): Promise<SymHit[]> {
  const all = [...clients].filter(([key]) => key.startsWith(k(repo, "")));
  const lists = await Promise.all(
    all.map(async ([, p]) => {
      const c = await p;
      if (!c || c.client.serverCapabilities?.workspaceSymbolProvider === false) return [];
      return c.client
        .request<unknown, Parameters<typeof flatSymbols>[0]>("workspace/symbol", { query })
        .then((r) => hits(repo, flatSymbols(r)), () => []);
    }),
  );
  return lists.flat();
}

// ---------- Umbenennen ueber Dateien (F2) ----------

type PrepareRename = LspRange | { range: LspRange; placeholder: string } | { defaultBehavior: boolean } | null;

const renameCmd: Command = (view) => {
  const plugin = LSPPlugin.get(view);
  const word = view.state.wordAt(view.state.selection.main.head);
  const caps = plugin?.client.serverCapabilities;
  if (!plugin || !word || (caps && !caps.renameProvider)) return false;
  void rename(view, plugin, word);
  return true;
};

async function rename(view: EditorView, plugin: LSPPlugin, word: { from: number; to: number }) {
  const ws = plugin.client.workspace as StoreWorkspace;
  let from = word.from;
  let value = view.state.sliceDoc(word.from, word.to);
  // Ask first where the server supports it: keywords, literals and library symbols get a message, not a dialog.
  const prov = plugin.client.serverCapabilities?.renameProvider;
  if (typeof prov === "object" && prov.prepareProvider) {
    plugin.client.sync();
    const doc = plugin.syncedDoc;
    const r = await plugin.client
      .request<unknown, PrepareRename>("textDocument/prepareRename", { position: plugin.toPosition(word.from, doc), textDocument: { uri: plugin.uri } })
      .catch(() => undefined);
    if (r === null) return void showDialog(view, { label: t("Hier lässt sich nichts umbenennen"), top: true });
    const range = r && ("range" in r ? r.range : "start" in r ? r : null);
    if (range && doc === plugin.syncedDoc) {
      from = plugin.unsyncedChanges.mapPos(plugin.fromPosition(range.start, doc));
      value = r && "placeholder" in r ? r.placeholder : view.state.sliceDoc(from, plugin.unsyncedChanges.mapPos(plugin.fromPosition(range.end, doc)));
    }
  }
  const { close, result } = showDialog(view, {
    label: t("Neuer Name"),
    input: { name: "name", value },
    focus: true,
    submitLabel: t("Umbenennen"),
    class: "cm-lsp-rename-panel",
  });
  const form = await result;
  view.dispatch({ effects: close });
  const name = (form?.elements.namedItem("name") as HTMLInputElement | null)?.value;
  if (!name || name === value) return;
  try {
    plugin.client.sync();
    // Mapping ab hier: Syncs bis zur Antwort (autoSync, disk) und waehrend der Vorschau verschieben sonst die Positionen.
    const n = await plugin.client.withMapping(async (m) => {
      const res = await plugin.client.request<unknown, Parameters<typeof editsOf>[0]>("textDocument/rename", {
        newName: name,
        position: plugin.toPosition(from),
        textDocument: { uri: plugin.uri },
      });
      const edits = editsOf(res);
      const sum = renameSummary(ws.repo, edits);
      // Other files change too: show where before touching them, as Rider's rename preview.
      if (sum.files.length > 1) {
        const ok = await confirm(t("{count} Stellen in {files} Dateien werden geändert.", { count: sum.count, files: sum.files.length }), t("Umbenennen"), t("„{from}“ in „{to}“ umbenennen?", { from: value, to: name }), { items: sum.files, tone: "default" });
        if (!ok) return -1;
      }
      return applyWorkspaceEdit(ws, edits, m);
    });
    if (n === 0) showDialog(view, { label: t("Nichts zum Umbenennen gefunden"), top: true });
    else if (n > 0) showDialog(view, { label: n === 1 ? t("In 1 Datei umbenannt") : t("In {n} Dateien umbenannt", { n }), top: true });
    view.focus();
  } catch (e) {
    plugin.reportError(t("Umbenennen fehlgeschlagen"), e);
  }
}

/** Offene Editoren per Transaktion (Undo), Puffer ohne Editor im Store, alles andere direkt auf der Platte. */
async function applyWorkspaceEdit(ws: StoreWorkspace, all: Edit[], m: WorkspaceMapping): Promise<number> {
  const repo = ws.repo;
  // Erst pruefen und umrechnen, dann aendern: nie halb umbenennen, nie ausserhalb des Projekts schreiben.
  const items = all
    .filter((e) => e.edits.length)
    .map((e) => {
      const path = uriPath(repo, e.uri);
      if (path === null) throw new Error(t("Datei außerhalb des Projekts: {uri}", { uri: e.uri }));
      const f = ws.byPath(path);
      // Nicht beim Server geoeffnet: seine Positionen beziehen sich auf die Platte, nicht auf den Puffer.
      if (!f && peek(repo)?.files[path]?.dirty) throw new Error(t("Ungespeicherte Änderungen in {path}: erst speichern", { path }));
      const view = f?.view && LSPPlugin.get(f.view) ? f.view : null;
      // Server-URI evtl. anders kodiert (c%3A): das Mapping kennt nur die eigene.
      const changes =
        view &&
        e.edits.map((x) => ({
          from: m.mapPosition(f!.uri, x.range.start),
          to: m.mapPosition(f!.uri, x.range.end),
          insert: x.newText,
        }));
      return { ...e, path, view, changes };
    });
  for (const e of items) {
    const path = e.path;
    if (e.view) {
      e.view.dispatch({ changes: e.changes!, userEvent: "rename" });
      continue;
    }
    const buf = peek(repo)?.files[path];
    if (buf) {
      setText(repo, path, applyEdits(buf.text, e.edits));
      // Von aussen ersetzt: ein offener Editor ohne Server-Anbindung zieht so nach.
      buf.rev++;
      void disk(repo, path);
      continue;
    }
    const t = await fs.read(repo, path);
    await fs.write(repo, path, applyEdits(t.content, e.edits), t.crlf, t.bom, t.mtime, false);
  }
  ws.client.sync();
  return items.length;
}

// ---------- Quick-Fixes (Alt+Enter wie Rider, Mod-. wie VS/VS Code) ----------

type Cmd = { title: string; command: string; arguments?: unknown[] };
type Action = { title: string; isPreferred?: boolean; edit?: Parameters<typeof editsOf>[0]; command?: Cmd; data?: unknown };

const ACTION_CAPS = {
  textDocument: {
    codeAction: {
      // Ohne Literal-Support liefern viele Server nur Commands statt fertiger Edits.
      codeActionLiteralSupport: {
        codeActionKind: { valueSet: ["", "quickfix", "refactor", "refactor.extract", "refactor.inline", "refactor.rewrite", "source", "source.organizeImports"] },
      },
      isPreferredSupport: true,
      dataSupport: true,
      resolveSupport: { properties: ["edit"] },
    },
  },
  workspace: { applyEdit: true, workspaceEdit: { documentChanges: true } },
};

const actionsCmd: Command = (view) => {
  const plugin = LSPPlugin.get(view);
  if (!plugin?.client.serverCapabilities?.codeActionProvider) return false;
  const { from, to, head } = view.state.selection.main;
  const ws = plugin.client.workspace as StoreWorkspace;
  const path = ws.getFile(plugin.uri)?.path;
  void (async () => {
    plugin.client.sync();
    const start = plugin.toPosition(from);
    const end = plugin.toPosition(to);
    // Befunde der betroffenen Zeilen: daraus bauen die Server ihre Quick-Fixes.
    const diagnostics = (path ? (lsp.diags[k(ws.repo, path)]?.list ?? []) : []).filter((d) => d.range.start.line <= end.line && d.range.end.line >= start.line);
    const res = await plugin.client.request<unknown, (Action | Cmd)[] | null>("textDocument/codeAction", {
      textDocument: { uri: plugin.uri },
      range: { start, end },
      context: { diagnostics: $state.snapshot(diagnostics), triggerKind: 1 },
    });
    // Inzwischen weitergetippt oder Cursor bewegt: Menue gehoerte zur alten Stelle.
    if (view.state.selection.main.head !== head) return;
    const items = (res ?? [])
      .map((a): Action => (typeof a.command === "string" ? { title: a.title, command: a as Cmd } : (a as Action)))
      .sort((a, b) => Number(!!b.isPreferred) - Number(!!a.isPreferred));
    if (!items.length) return void showDialog(view, { label: t("Keine Quick-Fixes an dieser Stelle"), top: true });
    showPick(
      view,
      head,
      items.map((a) => ({ label: a.title, run: () => void runAction(plugin.client, a).catch((e) => plugin.reportError(t("Quick-Fix fehlgeschlagen"), e)) })),
    );
  })().catch((e) => plugin.reportError(t("Quick-Fixes konnten nicht geladen werden"), e));
  return true;
};

async function runAction(client: LSPClient, a: Action) {
  const caps = client.serverCapabilities?.codeActionProvider;
  if (!a.edit && !a.command && typeof caps === "object" && caps.resolveProvider) a = await client.request<Action, Action>("codeAction/resolve", a);
  const edit = a.edit;
  if (edit) await client.withMapping((m) => applyWorkspaceEdit(client.workspace as StoreWorkspace, editsOf(edit), m));
  // Der Server schickt die Aenderungen dann per workspace/applyEdit (serverEdit).
  if (a.command) await client.request("workspace/executeCommand", { command: a.command.command, arguments: a.command.arguments });
}

async function serverEdit(conn: Conn, transport: Transport, id: number | string, edit: Parameters<typeof editsOf>[0]) {
  let result: { applied: boolean; failureReason?: string };
  try {
    await conn.client.withMapping((m) => applyWorkspaceEdit(conn.ws, editsOf(edit), m));
    result = { applied: true };
  } catch (e) {
    result = { applied: false, failureReason: e instanceof Error ? e.message : String(e) };
  }
  transport.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

// ---------- Tool "lsp" for Claude (MCP, src-tauri/src/ide.rs via agent.svelte.ts) ----------

export type LspArgs = {
  operation?: string;
  path?: string;
  line?: number;
  end_line?: number;
  symbol?: string;
  column?: number;
  query?: string;
  new_name?: string;
  title?: string;
};

/** Connection with the file open at its server, synced to the editor buffer or, without an editor, to the disk. */
async function fileAt(repo: string, path: string): Promise<{ conn: Conn; f: File }> {
  // Same consent as the editor: language servers run project code.
  if (!editor(repo).lsp) throw new Error(t("Language-Server sind für dieses Projekt nicht erlaubt: der Nutzer muss sie im Editor zulassen."));
  const sv = serverFor(path);
  if (!sv) throw new Error(t("Kein Language-Server für {path}.", { path }));
  const key = k(repo, sv.server);
  const conn = key in lsp.status ? null : await (clients.get(key) ?? connect(repo, sv.server));
  if (!conn) throw new Error(lsp.status[key] || t("Language-Server {server} läuft nicht.", { server: sv.server }));
  const disk = await fs.read(repo, path);
  let f = conn.ws.byPath(path);
  if (!f) {
    conn.ws.openBackground(path, disk.content, disk.mtime);
    f = conn.ws.byPath(path)!;
  } else if (!f.view && !peek(repo)?.files[path]?.dirty && f.doc.toString() !== disk.content) {
    // Changed on disk since (Claude's own edits): the server must see the new text.
    f.pending = Text.of(disk.content.split("\n"));
    f.stale = true;
    if (f.mtime !== undefined) f.mtime = disk.mtime;
  }
  await conn.client.initializing;
  conn.client.sync();
  return { conn, f };
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 1-based line plus symbol (first whole-word hit, else first hit) or 1-based column as an LSP position. */
function posOf(doc: Text, a: LspArgs): LspPos {
  if (!a.line || a.line < 1 || a.line > doc.lines) throw new Error(t("line fehlt oder liegt außerhalb der Datei (1–{n}).", { n: doc.lines }));
  const text = doc.line(a.line).text;
  if (!a.symbol) return { line: a.line - 1, character: Math.min(Math.max(0, (a.column ?? 1) - 1), text.length) };
  const m = new RegExp(`(?<![\\w$])${esc(a.symbol)}(?![\\w$])`).exec(text);
  const i = m ? m.index : text.indexOf(a.symbol);
  if (i < 0) throw new Error(t("„{symbol}“ steht nicht in Zeile {line}: {text}", { symbol: a.symbol, line: a.line, text: text.trim() }));
  return { line: a.line - 1, character: i };
}

/** Locations as "path:line:col  code" (1-based), at most 200. */
async function where(repo: string, ws: StoreWorkspace, locs: Loc[]): Promise<string> {
  if (!locs.length) return t("Nichts gefunden.");
  const docs = new Map<string, Promise<WorkspaceFile | null>>();
  const all = uniqueLocs(locs);
  const out = await Promise.all(
    all.slice(0, 200).map(async (l) => {
      if (!docs.has(l.uri)) docs.set(l.uri, ws.requestFile(l.uri));
      const doc = (await docs.get(l.uri))?.doc;
      const n = l.range.start.line + 1;
      const code = doc && n <= doc.lines ? doc.line(n).text.trim().slice(0, 200) : "";
      return `${uriPath(repo, l.uri) ?? l.uri}:${n}:${l.range.start.character + 1}  ${code}`;
    }),
  );
  return out.join("\n") + (all.length > 200 ? "\n" + t("… {n} weitere", { n: all.length - 200 }) : "");
}

const NAV: Record<string, [string, string]> = {
  definition: ["textDocument/definition", "definitionProvider"],
  type_definition: ["textDocument/typeDefinition", "typeDefinitionProvider"],
  implementation: ["textDocument/implementation", "implementationProvider"],
  references: ["textDocument/references", "referencesProvider"],
};

/** Edits from Claude's tool calls are saved at once: Claude reads files from disk. Dirty buffers would mix in the user's unsaved work. */
function notDirty(repo: string, paths: string[]) {
  const dirty = paths.filter((p) => peek(repo)?.files[p]?.dirty);
  if (dirty.length) throw new Error(t("Ungespeicherte Änderungen im Editor: {paths}. Der Nutzer muss erst speichern oder verwerfen.", { paths: dirty.join(", ") }));
}

async function saveAll(repo: string, paths: Iterable<string>) {
  for (const p of paths) {
    if (!peek(repo)?.files[p]?.dirty || (await save(repo, p))) continue;
    const s = peek(repo);
    throw new Error(t("{path} wurde geändert, aber nicht gespeichert: {why}", { path: p, why: s?.error || (s?.files[p]?.conflict ? t("Datei wurde außerhalb geändert.") : "?") }));
  }
}

async function codeActions(conn: Conn, f: File, a: LspArgs): Promise<Action[]> {
  if (!conn.client.serverCapabilities?.codeActionProvider) throw new Error(t("Der Language-Server bietet keine Code-Aktionen."));
  const start = posOf(f.doc, a);
  const last = Math.min(Math.max(a.end_line ?? a.line!, a.line!), f.doc.lines);
  const end = a.end_line ? { line: last - 1, character: f.doc.line(last).length } : start;
  const diagnostics = (lsp.diags[k(conn.ws.repo, f.path)]?.list ?? []).filter((d) => d.range.start.line <= end.line && d.range.end.line >= start.line);
  const res = await conn.client.request<unknown, (Action | Cmd)[] | null>("textDocument/codeAction", {
    textDocument: { uri: f.uri },
    range: { start, end },
    context: { diagnostics: $state.snapshot(diagnostics), triggerKind: 1 },
  });
  return (res ?? []).map((x): Action => (typeof x.command === "string" ? { title: x.title, command: x as Cmd } : (x as Action)));
}

/** MCP tool "lsp": navigation, types, symbols, quick fixes, rename and format through the editor's language servers. */
export async function lspTool(repo: string, a: LspArgs): Promise<string> {
  const op = a.operation ?? "";
  // Open tabs of a hidden editor are not polled: bring unchanged buffers to the disk state (Claude's own edits) first.
  await poll(repo);
  if (op === "workspace_symbols") {
    if (a.path) await fileAt(repo, a.path);
    const hits = await workspaceSymbols(repo, a.query ?? "");
    if (!hits.length) return a.path ? t("Nichts gefunden.") : t("Nichts gefunden. Ohne path werden nur bereits laufende Server gefragt.");
    return hits.slice(0, 200).map((h) => `${h.name}${h.container ? ` (${h.container})` : ""}  ${h.path}:${h.line}`).join("\n");
  }
  if (!a.path) throw new Error(t("path fehlt."));
  const { conn, f } = await fileAt(repo, a.path);
  const { client, ws } = conn;
  const caps = client.serverCapabilities ?? {};
  const doc = { textDocument: { uri: f.uri } };
  const nav = NAV[op];
  if (nav) {
    if (!(caps as Record<string, unknown>)[nav[1]]) throw new Error(t("Der Language-Server kann {op} nicht.", { op }));
    const params = { ...doc, position: posOf(f.doc, a), ...(op === "references" ? { context: { includeDeclaration: true } } : {}) };
    return where(repo, ws, toLocs(await client.request<unknown, Parameters<typeof toLocs>[0]>(nav[0], params)));
  }
  switch (op) {
    case "hover": {
      const r = await client.request<unknown, Hover | null>("textDocument/hover", { ...doc, position: posOf(f.doc, a) });
      const c = r?.contents;
      if (!c || (Array.isArray(c) && !c.length)) return t("Keine Information an dieser Stelle.");
      return Array.isArray(c) ? c.map(markdown).join("\n\n") : typeof c === "string" || "language" in c ? markdown(c) : c.value;
    }
    case "document_symbols": {
      const hits = await documentSymbols(repo, f.path);
      return hits.length ? hits.map((h) => `${h.name}${h.container ? ` (${h.container})` : ""}  :${h.line}`).join("\n") : t("Nichts gefunden.");
    }
    case "code_actions": {
      const list = await codeActions(conn, f, a);
      return list.length ? list.map((x) => `${x.title}${x.isPreferred ? " *" : ""}`).join("\n") : t("Keine Code-Aktionen an dieser Stelle.");
    }
    case "apply_code_action": {
      const hit = (await codeActions(conn, f, a)).find((x) => x.title === a.title);
      if (!hit) throw new Error(t("Keine Code-Aktion „{title}“ an dieser Stelle; code_actions listet sie.", { title: a.title ?? "" }));
      const open = Object.values(peek(repo)?.files ?? {});
      notDirty(repo, open.map((x) => x.path));
      await runAction(client, hit);
      await saveAll(repo, open.map((x) => x.path));
      return t("Angewendet und gespeichert: {title}", { title: hit.title });
    }
    case "rename": {
      if (!a.new_name) throw new Error(t("new_name fehlt."));
      if (!caps.renameProvider) throw new Error(t("Der Language-Server kann nicht umbenennen."));
      const position = posOf(f.doc, a);
      const sum = await client.withMapping(async (m) => {
        const edits = editsOf(await client.request<unknown, Parameters<typeof editsOf>[0]>("textDocument/rename", { ...doc, position, newName: a.new_name }));
        const paths = edits.flatMap((e) => uriPath(repo, e.uri) ?? []);
        notDirty(repo, paths);
        await applyWorkspaceEdit(ws, edits, m);
        await saveAll(repo, paths);
        return renameSummary(repo, edits);
      });
      if (!sum.count) return t("Nichts zum Umbenennen gefunden.");
      return t("{count} Stellen geändert und gespeichert:", { count: sum.count }) + "\n" + sum.files.map((x) => `${x.name}  ${x.detail}`).join("\n");
    }
    case "format": {
      if (!caps.documentFormattingProvider) throw new Error(t("Der Language-Server kann diese Datei nicht formatieren."));
      notDirty(repo, [f.path]);
      const st = f.view?.state;
      // Without an editor the file decides: tabs if a line starts with one, else the smallest space indent (4 if none).
      const text = f.doc.toString();
      const spaces = [...text.matchAll(/^( +)[^\s*]/gm)].reduce((n, m) => Math.min(n, m[1].length), Infinity);
      const options = st
        ? { tabSize: getIndentUnit(st), insertSpaces: !st.facet(indentUnit).includes("\t") }
        : { tabSize: spaces === Infinity ? 4 : spaces, insertSpaces: !/^\t/m.test(text) };
      const n = await client.withMapping(async (m) => {
        const edits = await client.request<unknown, TextEdit[] | null>("textDocument/formatting", { ...doc, options });
        if (!edits?.length) return 0;
        await applyWorkspaceEdit(ws, [{ uri: f.uri, edits }], m);
        await saveAll(repo, [f.path]);
        return edits.length;
      });
      return n ? t("Formatiert und gespeichert.") : t("Schon formatiert.");
    }
  }
  throw new Error(t("Unbekannte operation: {op}", { op }));
}
