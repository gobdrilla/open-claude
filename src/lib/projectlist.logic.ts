// Reihenfolge und Suche der Projekte, gemeinsam fuer die Startliste und die Projektwahl fuer neue Sitzungen.
import { fuzzy } from "./fuzzy.ts";
import { t } from "./i18n.ts";
import type { Repo } from "./projects.svelte.ts";

/** Repo-Pfad in Ordner + Name trennen. */
export function split(rel: string): [string, string] {
  const i = Math.max(rel.lastIndexOf("/"), rel.lastIndexOf("\\"));
  return i < 0 ? ["", rel] : [rel.slice(0, i), rel.slice(i + 1)];
}

export type Hit = { repo: Repo; dir: string; name: string; marks: number[]; score: number };
export type Order = { pins: readonly string[]; extra: readonly string[]; running: ReadonlySet<string> };

/** Zeile, die Enter treffen soll: ein exakter oder am Anfang passender Name schlaegt lose Treffer, auch weiter unten. */
export function bestMatch(rows: readonly { key: string; name: string }[], query: string): string | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return;
  const names = rows.map((r) => r.name.toLowerCase());
  let i = names.indexOf(q);
  if (i < 0) i = names.findIndex((n) => n.startsWith(q));
  return rows[i < 0 ? 0 : i]?.key;
}

/** Namen der Gruppenmitglieder; missing = nicht (mehr) in der Projektliste. */
export const members = (paths: readonly string[], repos: readonly Repo[]) =>
  paths.map((p) => {
    const repo = repos.find((r) => r.path === p);
    return { name: split(repo?.rel ?? p)[1], missing: !repo };
  });

/** Angepinntes zuerst, dann Laufendes, sonst nach Ordner gruppiert — bei Suche eine Liste nach Relevanz. */
export function listGroups(repos: readonly Repo[], query: string, { pins, extra, running }: Order): { heading: string; items: Hit[] }[] {
  const q = query.trim();
  const hits = repos
    .map((repo) => {
      const [dir, name] = split(repo.rel);
      // Name zaehlt doppelt: wer "backend" tippt, meint das Projekt, nicht den Ordner.
      const onName = fuzzy(name, q);
      const onPath = fuzzy(repo.rel, q);
      // "rust" oder "c#" tippen soll die passenden Projekte zeigen, aber nie vor Namenstreffern.
      const onLang = q.length > 1 ? fuzzy([repo.kind, ...(repo.langs ?? [])].filter(Boolean).join(" "), q) : null;
      if (!onName && !onPath && !onLang) return null;
      return {
        repo,
        dir,
        name,
        marks: onName?.hits ?? [],
        score: Math.max((onName?.score ?? -99) * 2, onPath?.score ?? -99, (onLang?.score ?? -99) - 10),
      };
    })
    .filter((m) => m !== null)
    .sort((a, b) => (q ? b.score - a.score : a.repo.rel.localeCompare(b.repo.rel)));

  // Laufende Sessions oben, sonst bleibt die Reihenfolge (sort ist stabil).
  const pinned = hits.filter((h) => pins.includes(h.repo.path)).sort((a, b) => +running.has(b.repo.path) - +running.has(a.repo.path));
  const live = hits.filter((h) => !pins.includes(h.repo.path) && running.has(h.repo.path));
  const rest = hits.filter((h) => !pins.includes(h.repo.path) && !running.has(h.repo.path));
  const head = [
    ...(pinned.length ? [{ heading: t("Angepinnt"), items: pinned }] : []),
    ...(live.length ? [{ heading: t("Aktiv"), items: live }] : []),
  ];

  if (q) return [...head, { heading: "", items: rest }];

  const by = new Map<string, Hit[]>();
  for (const h of rest) {
    // Einzelprojekte liegen ausserhalb des Dev-Ordners, ihr Pfad sagt dort nichts
    const top = extra.includes(h.repo.path) ? t("Einzeln hinzugefügt") : h.dir.split(/[\\/]/)[0] || t("Direkt im Ordner");
    (by.get(top) ?? by.set(top, []).get(top)!).push(h);
  }
  return [...head, ...[...by].map(([heading, items]) => ({ heading, items }))];
}
