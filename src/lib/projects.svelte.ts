// Projektliste samt Dev-Ordner, Pins und Gruppen; geladen wird in der Startreihenfolge von +page.svelte.
import { invoke } from "@tauri-apps/api/core";
import type { RepoGroup } from "./components/GroupDialog.svelte";
import { settings } from "./settings.ts";

export type Repo = {
  path: string;
  rel: string;
  branch: string;
  last_commit: string;
  langs: string[];
  /** Projekttyp (Unity, Tauri, ...); fehlt in alten Caches. */
  kind?: string | null;
};
export type Cache = { root: string; repos: Repo[]; at: number };

export const projects = $state({
  // Leer = ohne Dev-Ordner, dann nur die einzeln hinzugefuegten Projekte (extra).
  root: "",
  extra: [] as string[],
  repos: [] as Repo[],
  pins: [] as string[],
  repoGroups: [] as RepoGroup[],
  error: "",
  scanning: true,
  scannedAt: 0,
  fromCache: false,
});

/** Repo-Pfad in Ordner + Name trennen. */
export function split(rel: string): [string, string] {
  const i = Math.max(rel.lastIndexOf("/"), rel.lastIndexOf("\\"));
  return i < 0 ? ["", rel] : [rel.slice(0, i), rel.slice(i + 1)];
}

export const isFree = (repo?: Repo) => repo?.rel === "~" && !repo.branch;

export async function togglePin(path: string) {
  projects.pins = projects.pins.includes(path) ? projects.pins.filter((p) => p !== path) : [...projects.pins, path];
  await settings.set("pins", projects.pins);
}

export const saveCache = (root = projects.root) =>
  settings.set("cache", { root, repos: projects.repos, at: projects.scannedAt } satisfies Cache);

/** Nach jedem gueltigen Scan; +page.svelte setzt done (Fokus ins Suchfeld). */
export const scanned = { done: () => {} };

// Nur der zuletzt gestartete Scan zaehlt, sonst ueberschreibt ein alter Ordner den neuen.
let scanGen = 0;

export async function rescan() {
  const g = ++scanGen;
  const r = projects.root;
  projects.scanning = true;
  projects.error = "";
  try {
    const found = await invoke<Repo[]>("scan", { root: r, extra: projects.extra });
    if (g !== scanGen) return;
    projects.repos = found;
    projects.scannedAt = Date.now();
    projects.fromCache = false;
    await saveCache(r);
  } catch (e) {
    if (g !== scanGen) return;
    projects.repos = [];
    projects.error = String(e);
  }
  projects.scanning = false;
  scanned.done();
}

/** Nach Klonen/Hinzufuegen neu einlesen. Liegt das Projekt nicht im Dev-Ordner,
 *  merkt es sich die Liste als Einzelprojekt. */
export async function addPath(path: string) {
  await rescan();
  const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  let hit = projects.repos.find((r) => norm(r.path) === norm(path));
  if (!hit) {
    projects.extra = [...projects.extra, path];
    await settings.set("extra", projects.extra);
    await rescan();
    hit = projects.repos.find((r) => norm(r.path) === norm(path));
  }
  return hit;
}

/** Einzelprojekt nur aus der Liste nehmen, der Ordner bleibt. */
export async function unlist(path: string) {
  projects.extra = projects.extra.filter((p) => p !== path);
  await settings.set("extra", projects.extra);
  projects.repos = projects.repos.filter((r) => r.path !== path);
  if (projects.pins.includes(path)) await togglePin(path);
}
