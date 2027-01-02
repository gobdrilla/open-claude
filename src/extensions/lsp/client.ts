// Ein LSP-Client und ein Prozess je (Projekt, Server), gestartet bei Bedarf. Schnittstelle fuer den Rest der Erweiterung:
//
//   request(project, path)      Client fuer die Datei, startet den Server bei Bedarf; gleichzeitige Aufrufe teilen sich einen Start.
//                               Der erste im Projekt oeffnet die Freigabefrage, darum nur aus einem sichtbaren Editor aufrufen; wer
//                               nicht fragen darf (Claudes Werkzeug), prueft vorher ctx.process.access(). null: kein Server fuer die
//                               Endung, abgelehnt (still), gescheitert oder abgestuerzt (kein stiller Neustart, erst retry).
//   clientOf(project, server)   Der laufende Client, ohne zu starten.
//   stateOf(project, server)    Stand, siehe State; undefined: nie gestartet oder zu Ende, ohne dass es jemanden kuemmert.
//   onState(listener)           Jede Aenderung davon. attach.ts bindet danach alle Editoren neu an clientOf() an; "failed" traegt den Text fuer die Fehlerleiste. Bis clear(), also je Aktivierung neu anmelden.
//   retry(project, server)      "Erneut versuchen" der Fehlerleiste, startet auch einen laufenden Server neu.
//   serverFor(path)             (servers.ts) Schluessel des Servers und languageId fuer client.plugin().
//
// Was der Client braucht, gehoert nach connect(): Dokumente (workspace.ts), Funktionen im Editor (features.ts), Befunde
// (diagnostics.ts), Anfragen des Servers (REQUESTS).
import DOMPurify from "dompurify";
import type { RpcProcess } from "../../lib/plugins/atelier-editor";
import type { LSPClient, StateEffectType, Transport } from "./cm.ts";
import { refreshLens } from "./codeLens.ts";
import { Client } from "./completion.ts";
import { publish, unpublish } from "./diagnostics.ts";
import { serverEdit } from "./edits.ts";
import { features } from "./features.ts";
import { ctx } from "./host.ts";
import { t } from "./i18n.ts";
import { refreshInlay } from "./inlay.ts";
import type { LspPos } from "./position.ts";
import { renameAt } from "./rename.ts";
import { refreshSemantic } from "./semantic.ts";
import { accessOf, commandOf, foreignOf, hintOf, initOptions, isForeign, launch, Missing, resetServers, runnable, serverFor, settingsOf } from "./servers.ts";
import { fileUri } from "./uri.ts";
import { StoreWorkspace } from "./workspace.ts";

/** denied: im Projekt abgelehnt, nichts anzeigen. failed: Startfehler oder Absturz, bleibt bis retry oder bis im Projekt kein Dokument mehr offen ist. */
export type State = { phase: "starting" | "installing" | "running" | "denied" } | { phase: "failed"; error: string };
type Conn = { project: string; server: string; job: Promise<LSPClient | null>; client?: LSPClient; proc?: RpcProcess };

const conns = new Map<string, Conn>();
const states = new Map<string, State>();
const listeners = new Set<(project: string, server: string, state?: State) => void>();
/** Server, die ein neuer Versuch schon repariert hat: ein zweites Mal hilft es nicht. */
const repaired = new Set<string>();
/** Letzter Startfehler: ohne offenes Dokument vergisst die Verbindung ihn sofort, Claudes Werkzeug will ihn trotzdem nennen. */
const failures = new Map<string, string>();
/** Ausgeschaltet: der Abbau der Editoren fragt noch an, mit totem ctx. */
let off = false;

const k = (project: string, server: string) => `${project}\n${server}`;
const message = (e: unknown) => (typeof e === "object" && e && "message" in e ? String(e.message) : String(e));

export const clientOf = (project: string, server: string): LSPClient | undefined => conns.get(k(project, server))?.client;
export const stateOf = (project: string, server: string): State | undefined => states.get(k(project, server));

export function onState(listener: (project: string, server: string, state?: State) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function set(project: string, server: string, state?: State) {
  const id = k(project, server);
  // Denselben Stand nicht noch einmal melden: ein Zuhoerer, der auf "denied" neu anfragt, liefe sonst im Kreis.
  if (states.get(id)?.phase === state?.phase) return;
  if (state) states.set(id, state);
  else states.delete(id);
  for (const l of [...listeners])
    try {
      l(project, server, state);
    } catch (e) {
      console.error("[lsp]", e);
    }
}

export async function request(project: string, path: string): Promise<LSPClient | null> {
  const hit = serverFor(path);
  return hit ? open(project, hit.server) : null;
}

/** after: Ende des Vorgaengers, damit nie zwei Prozesse desselben Servers laufen. */
function open(project: string, server: string, ask = false, after?: Promise<unknown>): Promise<LSPClient | null> {
  if (off) return Promise.resolve(null);
  const id = k(project, server);
  let conn = conns.get(id);
  if (!conn) {
    // Erst eintragen, dann starten: run() prueft daran, ob es noch gemeint ist.
    conn = { project, server, job: Promise.resolve(null) };
    conns.set(id, conn);
    conn.job = run(conn, ask, after);
  }
  return conn.job;
}

const live = (conn: Conn) => conns.get(k(conn.project, conn.server)) === conn;

async function run(conn: Conn, ask: boolean, after?: Promise<unknown>): Promise<LSPClient | null> {
  const { project, server } = conn;
  // Der eigene ctx: nach dem Ausschalten wirft er, statt fuer die naechste Aktivierung einen zweiten Prozess zu starten.
  const c = ctx;
  const mine = () => live(conn);
  const denied = () => accessOf(c, project, server).then((a) => a === "denied");
  const refuse = () => {
    // Nicht merken: beim naechsten Mal kann die Freigabe zurueckgesetzt oder erteilt sein.
    conns.delete(k(project, server));
    set(project, server, { phase: "denied" });
    return null;
  };
  try {
    await after;
    if (!ask && (await denied())) return mine() ? refuse() : null;
    if (!mine()) return null;
    set(project, server, { phase: "starting" });
    for (let repair = false; ; repair = true) {
      const oninstall = (on: boolean) => void (mine() && set(project, server, { phase: on ? "installing" : "starting" }));
      const { proc, repairable } = await launch(c, project, server, { ask, repair, live: mine, oninstall });
      if (!mine()) return proc.dispose(), null;
      if (repair) repaired.add(server);
      try {
        const client = await connect(conn, proc, c.plugin.dataDir);
        if (!mine()) return null;
        set(project, server, { phase: "running" });
        return client;
      } catch (e) {
        if (repair || !repairable || repaired.has(server) || !mine()) throw e;
      }
    }
  } catch (e) {
    if (!mine()) return null;
    failures.set(k(project, server), message(e));
    if (!(e instanceof Missing) && (await denied().catch(() => false))) return mine() ? refuse() : null;
    // Waehrend des Starts geschlossen: das Projekt oder sein letztes Dokument.
    if (!isOpen(project)) drop(project);
    else if (!mine()) return null;
    else if (!hasDocs(project)) forget(conn);
    else set(project, server, { phase: "failed", error: message(e) });
    return null;
  }
}

// lsp-client meldet Pull-Diagnostics an (textDocument.diagnostic), fragt aber nie: rust-analyzer & Co. schicken
// dann keine Diagnostics beim Tippen. Gilt fuer @codemirror/lsp-client 6.3.0, bei Updates pruefen.
const INIT = /^\{"jsonrpc":"2\.0","id":\d+,"method":"initialize",/;
/** Frist je Anfrage: erste Antworten grosser Server (rust-analyzer beim Indexieren) dauern. */
const TIMEOUT_MS = 15_000;

/** Refresh-Anfrage: jeder sichtbare Editor dieses Servers fragt neu. */
const refresh = (effect: StateEffectType<null>) => (client: LSPClient) => {
  for (const f of (client.workspace as StoreWorkspace).files) f.view?.dispatch({ effects: effect.of(null) });
  return Promise.resolve(null);
};

/** Anfragen des Servers, die lsp-client mit MethodNotFound beantwortete. 6.6: Code Vision und die Anzeige-Funktionen fragen dabei neu. */
const REQUESTS: Record<string, (client: LSPClient, params: never) => Promise<unknown>> = {
  "workspace/applyEdit": (client, params: { edit: Parameters<typeof serverEdit>[1] }) => serverEdit(client, params.edit),
  "workspace/inlayHint/refresh": refresh(refreshInlay),
  "workspace/semanticTokens/refresh": refresh(refreshSemantic),
  "workspace/codeLens/refresh": refresh(refreshLens),
  // typescript-language-server nach "Extract to ...": den neuen Namen gleich umbenennen lassen, wie in VS Code.
  "_typescript.rename": (client, params: { textDocument: { uri: string }; position: LspPos }) => {
    renameAt((client.workspace as StoreWorkspace).getFile(params.textDocument.uri)?.view, params.position);
    return Promise.resolve(null);
  },
};

/** initialize/initialized ueber proc; wirft, wenn der Server vorher endet, ablehnt oder nicht antwortet (dann ist er beendet). */
async function connect(conn: Conn, proc: RpcProcess, dataDir: string): Promise<LSPClient> {
  const { project, server } = conn;
  const command = commandOf(server);
  const hint = hintOf(server);
  conn.proc = proc;
  const handlers = new Set<(m: string) => void>();
  const transport: Transport = {
    send(m) {
      if (INIT.test(m)) {
        const msg = JSON.parse(m);
        delete msg.params?.capabilities?.textDocument?.diagnostic;
        m = JSON.stringify(msg);
      }
      proc.send(m);
    },
    subscribe: (h) => void handlers.add(h),
    unsubscribe: (h) => void handlers.delete(h),
  };
  proc.onMessage((m) => {
    // Erst der Textvergleich: grosse Antworten sollen nicht zweimal durch JSON.parse.
    const method = Object.keys(REQUESTS).find((name) => m.includes(`"${name}"`));
    const r = method && JSON.parse(m);
    if (r && r.method === method && "id" in r)
      return void REQUESTS[r.method](client, r.params as never).then((result) => proc.send(JSON.stringify({ jsonrpc: "2.0", id: r.id, result })));
    for (const h of handlers) h(m);
  });
  // Letzte Zeilen von stderr fuer die Meldung, falls der Server abstuerzt.
  const tail: string[] = [];
  proc.onStderr((s) => {
    tail.push(...s.trimEnd().split("\n").map((l) => l.slice(0, 2000)));
    tail.splice(0, tail.length - 20);
  });
  const ended = proc.exited.then((code) => new Error(t("{command} beendet (Code {code}). {tail}\nPrüfen/Installieren: {hint}", { command, code: code ?? "–", tail: tail.join("\n"), hint: hint || command })));
  const client: LSPClient = new Client({
    rootUri: fileUri(project, ""),
    workspace: (c) => new StoreWorkspace(c, project),
    timeout: TIMEOUT_MS,
    initializationOptions: initOptions(server, dataDir),
    // Hover-Markdown landet per innerHTML in der Webview.
    sanitizeHTML: (h) => DOMPurify.sanitize(h),
    notificationHandlers: {
      "textDocument/publishDiagnostics": (c, params): boolean => (publish(server, c.workspace as StoreWorkspace, params), true),
    },
    extensions: features,
  });
  client.connect(transport);
  try {
    await Promise.race([client.initializing, ended.then((e) => Promise.reject(e))]);
  } catch (e) {
    client.disconnect();
    proc.dispose();
    // Erst nach dem Ende weiter: eine Reparatur ersetzt Dateien, die der Prozess unter Windows sperrt.
    await proc.exited;
    if (message(e) === "Request timed out") throw new Error(t("{command} antwortet nicht (nach {s} s beendet).", { command, s: TIMEOUT_MS / 1000 }));
    // Der Server lehnt initialize ab: Antwort { code, message }, kein Error.
    throw e instanceof Error ? e : new Error(`${command}: ${message(e)}`);
  }
  conn.client = client;
  const settings = settingsOf(server);
  if (settings) client.notification("workspace/didChangeConfiguration", { settings });
  void ended.then((e) => crashed(conn, e));
  return client;
}

/** Der Server ist von selbst zu Ende (beendet ihn die Erweiterung, ist conn schon ausgetragen): kein stiller Neustart. */
function crashed(conn: Conn, e: Error) {
  if (!live(conn)) return;
  const { project, server } = conn;
  conn.client?.disconnect();
  conn.client = undefined;
  conn.job = Promise.resolve(null);
  if (hasDocs(project)) return set(project, server, { phase: "failed", error: e.message });
  // Kein Dokument mehr offen (meist ist das Projekt zu, Rust beendet dann seine Prozesse): beim naechsten Bedarf frisch.
  forget(conn);
}

const hasDocs = (project: string) => ctx.editor.documents().some((d) => d.project === project);

function forget({ project, server }: Conn) {
  conns.delete(k(project, server));
  set(project, server);
}

export function retry(project: string, server: string): Promise<LSPClient | null> {
  const id = k(project, server);
  const old = conns.get(id);
  const phase = states.get(id)?.phase;
  // Schon dabei: ein zweiter Start neben dem laufenden waere ein zweiter Prozess.
  if (old && phase !== "running" && phase !== "failed") return old.job;
  old?.client?.disconnect();
  old?.proc?.dispose();
  return renew(project, server, false, old?.proc?.exited);
}

/** Neuer Start statt des bisherigen, sofort als "starting" gemeldet: sonst gaelte der alte Stand, bis der Vorgaenger beendet ist. */
function renew(project: string, server: string, ask: boolean, after?: Promise<unknown>) {
  conns.delete(k(project, server));
  const job = open(project, server, ask, after);
  set(project, server, { phase: "starting" });
  return job;
}

/** Hat das Projekt noch einen Editor? settings nimmt nur solche an (InProject), storage auch andere. */
export function isOpen(project: string): boolean {
  try {
    ctx.settings.get("lens", { project });
    return true;
  } catch {
    return false;
  }
}

function closed(project: string) {
  if (!isOpen(project)) return drop(project);
  // Kein Dokument mehr: Gescheitertes vergessen, sonst ueberlebte es Schliessen und Oeffnen des Projekts.
  if (!hasDocs(project)) for (const c of [...conns.values()]) if (c.project === project && stateOf(project, c.server)?.phase === "failed") forget(c);
}

/** Projekt geschlossen: alles darin vergessen und beenden. */
function drop(project: string) {
  for (const [id, conn] of conns) {
    if (conn.project !== project) continue;
    conns.delete(id);
    conn.client?.disconnect();
    conn.proc?.dispose();
  }
  for (const id of [...states.keys()]) if (id.startsWith(k(project, ""))) set(project, id.slice(project.length + 1));
}

/** Befehl "erlauben": fragt auch nach einer Ablehnung neu, je Server einer Erweiterung und einmal fuer die eigenen. */
async function allow(project?: string) {
  if (!project) return;
  const c = ctx;
  const keys = (paths: string[]) => [...new Set(paths.flatMap((p) => serverFor(p)?.server ?? []))];
  const opened = keys(c.editor.documents().filter((d) => d.project === project).map((d) => d.path));
  const all = [...new Set([...opened, ...keys(await c.fs.files({ project }))])];
  if (!all.length) return c.ui.notify(t("Kein Language-Server für die Dateien dieses Projekts."));
  // Was eine Frage lohnt: nicht erlaubt und startbar.
  const asks = async (s: string) => (await accessOf(c, project, s)) !== "granted" && (await runnable(c, project, s));
  const todo = (await Promise.all(all.map(async (s) => ((await asks(s)) ? s : null)))).filter((s) => s !== null);
  // Die eigenen teilen sich eine Freigabe: gestartet werden die der offenen Dateien, ohne solche nur einer aus dem Projekt.
  let own = todo.filter((s) => !isForeign(s) && opened.includes(s));
  if (!own.length) own = todo.filter((s) => !isForeign(s)).slice(0, 1);
  const servers = [...own, ...todo.filter(isForeign)];
  if (!servers.length) return c.ui.notify(t("In diesem Projekt wartet kein Language-Server auf eine Erlaubnis."));
  // Nacheinander, bis die Freigabe da ist: sonst fragte nach einem Nein der naechste gleich noch einmal. Die eigenen Server teilen
  // sich eine Freigabe, jeder einer Erweiterung hat seine.
  let refused = false;
  for (const server of servers) {
    if (refused && !isForeign(server)) continue;
    const granted = (await accessOf(c, project, server)) === "granted";
    // Vorher gescheitert (Programm fehlte): der Klick zaehlt als neuer Versuch.
    const job = (stateOf(project, server)?.phase === "failed" ? renew : open)(project, server, !granted);
    if (!granted) await job;
    if (!isForeign(server) && stateOf(project, server)?.phase === "denied") refused = true;
  }
}

export function start() {
  clear();
  off = false;
  ctx.commands.register("allow", (call) => allow(call.project));
  ctx.commands.register("restart", ({ project }) => {
    const mine = [...conns.values()].filter((c) => c.project === project);
    if (!mine.length) ctx.ui.notify(t("In diesem Projekt läuft kein Language-Server."));
    for (const c of mine) void retry(c.project, c.server);
  });
  // Beim Schliessen des Projekts gehen erst alle Dokumente zu, dann der Editor: danach nachsehen.
  ctx.editor.onDidClose((d) => queueMicrotask(() => closed(d.project)));
}

/**
 * Nach einer Aenderung der Server: die ihre Erweiterung nicht mehr beitraegt (ausgeschaltet, entfernt, geaendert) beenden und
 * vergessen; in den uebrigen schliessen, was jetzt einem anderen Server oder einer anderen Sprache gehoert.
 */
export function prune() {
  const gone = (server: string) => isForeign(server) && !foreignOf(server);
  for (const [id, conn] of conns) {
    if (!gone(conn.server)) continue;
    conns.delete(id);
    conn.client?.disconnect();
    conn.proc?.dispose();
  }
  for (const { project, server, client } of conns.values()) {
    const ws = client?.workspace as StoreWorkspace | undefined;
    for (const f of [...(ws?.files ?? [])]) {
      const sv = serverFor(f.path);
      if (sv?.server === server && sv.languageId === f.languageId) continue;
      ws!.close(f.path);
      unpublish(project, f.path);
    }
  }
  for (const id of [...states.keys()]) {
    const at = id.indexOf("\n");
    if (gone(id.slice(at + 1))) set(id.slice(0, at), id.slice(at + 1));
  }
}

/** Erweiterung aus: Modulzustand leeren, die Prozesse beendet danach die App (Disposables von ctx.process). */
export function clear() {
  off = true;
  const old = [...conns.values()];
  conns.clear();
  states.clear();
  listeners.clear();
  repaired.clear();
  failures.clear();
  resetServers();
  for (const c of old) c.client?.disconnect();
}

export const failureOf = (project: string, server: string): string | undefined => failures.get(k(project, server));
/** Die laufenden Clients des Projekts. */
export const clientsOf = (project: string): LSPClient[] => [...conns.values()].flatMap((c) => (c.project === project && c.client ? [c.client] : []));
/** Die gerade startenden (des Servers), ohne selbst zu starten. */
export const startsOf = (project: string, server?: string) =>
  [...conns.values()].flatMap((c) => (c.project === project && !c.client && (!server || c.server === server) ? [c.job] : []));
