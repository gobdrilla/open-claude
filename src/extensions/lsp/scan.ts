// Projektweite Probleme: laeuft, sobald das Probleme-Panel ein Projekt zeigt. Server starten, unterstuetzte Dateien ohne Editor
// oeffnen, danach alle 3 s mit der Platte abgleichen (Edits von Claude, git checkout).
import type { ExtensionHandle } from "../../lib/plugins/atelier-editor";
import * as client from "./client.ts";
import { ctx } from "./host.ts";
import { t } from "./i18n.ts";
import { projectScan, SCAN_MAX } from "./scan.logic.ts";
import { serverFor } from "./servers.ts";
import type { StoreWorkspace } from "./workspace.ts";

/** Projekte mit projektweiter Pruefung: Timer des Platten-Abgleichs und die Dateien, die sie oeffnet. */
const scans = new Map<string, { timer?: ReturnType<typeof setInterval>; open: Set<string> }>();
/** Laufende Pruefung je Projekt, Ergebnis = Zahl der Dateien ueber SCAN_MAX. */
const jobs = new Map<string, Promise<number>>();
/** Projekte, deren Pruefung mangels Freigabe nichts tat. */
const waiting = new Set<string>();
let handle: ExtensionHandle & { refresh(): void };

export function startScan() {
  handle = ctx.editor.registerProjectCheck(check);
  client.onState((project, _, state) => {
    if (!client.isOpen(project)) return stopScan(project);
    if (state?.phase !== "running" && state?.phase !== "failed") return;
    // Inzwischen erlaubt: die Meldung im Panel ersetzen.
    if (waiting.delete(project)) handle.refresh();
    // Ein neu gestarteter Server kennt die Hintergrund-Dateien nicht.
    else if (state.phase === "running" && scans.has(project)) void scan(project).catch(() => {});
  });
}

async function check(project: string) {
  const c = ctx;
  // Ohne Freigabe nichts starten: die Frage stellt erst der Klick auf den Knopf (oder ein Editor).
  if ((await c.process.access({ project })) !== "granted") {
    waiting.add(project);
    if (!(await c.fs.files({ project })).some((f) => serverFor(f))) return;
    return { message: t("Language-Server sind aus. Sie führen Projektcode aus."), command: "allow" };
  }
  waiting.delete(project);
  const more = await scan(project);
  if (more) return { message: t("Nur die ersten {max} Dateien geprüft, {more} weitere nicht.", { max: SCAN_MAX, more }) };
}

function scan(project: string): Promise<number> {
  let job = jobs.get(project);
  if (!job) {
    // Nach aus/an steht hier evtl. schon der Nachfolger: den nicht austragen.
    const mine: Promise<number> = run(project).finally(() => jobs.get(project) === mine && jobs.delete(project));
    jobs.set(project, (job = mine));
  }
  return job;
}

const workspaceOf = (project: string, path: string) => client.clientOf(project, serverFor(path)!.server)?.workspace as StoreWorkspace | undefined;

async function run(project: string): Promise<number> {
  const c = ctx;
  const live = () => ctx === c && client.isOpen(project);
  const files = await c.fs.files({ project });
  const plan = projectScan(files);
  const starts = [...plan.start.map((s) => files.find((f) => serverFor(f)?.server === s)!), ...plan.open];
  // request() je Server einmal: der erste Pfad genuegt.
  for (const path of new Map(starts.map((p) => [serverFor(p)!.server, p])).values()) {
    if (!live()) return 0;
    await client.request(project, path);
  }
  const times = await c.fs.mtimes(plan.open, { project });
  for (const [i, path] of plan.open.entries()) {
    if (!live()) return 0;
    const mtime = times[i];
    const ws = workspaceOf(project, path);
    if (mtime === null || !ws || ws.byPath(path)) continue;
    const text = await ws.textOf(path);
    if (text !== null && live()) workspaceOf(project, path)?.openBackground(path, text, mtime);
  }
  if (live()) {
    const timer = scans.get(project)?.timer ?? setInterval(() => void refresh(project).catch(() => {}), 3000);
    scans.set(project, { timer, open: new Set(plan.open) });
  }
  return plan.capped;
}

async function refresh(project: string) {
  if (!client.isOpen(project)) return stopScan(project);
  // Im Hintergrund nicht pollen (Windows: stat auf tausende Dateien kostet mit Defender spuerbar); beim Zurueckkehren holt der naechste Takt nach.
  if (!document.hasFocus()) return;
  for (const c of client.clientsOf(project)) await (c.workspace as StoreWorkspace).fromDisk();
}

/** Tab zu: Dateien der Pruefung bleiben beim Server offen, mit dem Stand der Platte (Puffer evtl. verworfen). true: nicht schliessen. */
export function keepScanned(project: string, path: string): boolean {
  const f = scans.has(project) && serverFor(path) ? workspaceOf(project, path)?.byPath(path) : null;
  // Zuerst im Editor geoeffnet (ohne mtime): nur behalten, wenn die Pruefung sie selbst oeffnen wuerde.
  if (!f || (f.mtime === undefined && !scans.get(project)!.open.has(path))) return false;
  f.mtime = -1;
  return true;
}

function stopScan(project: string) {
  clearInterval(scans.get(project)?.timer);
  scans.delete(project);
  waiting.delete(project);
}

export function clearScan() {
  for (const project of [...scans.keys()]) stopScan(project);
  waiting.clear();
  jobs.clear();
}
