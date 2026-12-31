// Deklarative Sprachen (contributes.languages mit grammar oder configuration) eingeschalteter Erweiterungen, ohne deren Code.
// Nur Rueckfall: kennt der Kern die Datei (cm.ts), bleibt es dabei. Angeschlossen ueber cmhost wie ctx.cm, darum gelten
// Ausschalten und Entfernen fuer offene Editoren ohne Verlust von Text, Undo und Cursor.
import type { LanguageSupport } from "@codemirror/language";
import { hasGrammar } from "../components/editor/cm.ts";
import { t } from "../i18n.ts";
import type { LanguageDecl } from "../extensions.logic.ts";
import type { Entry } from "../extensions.svelte.ts";
import { plugin as cmSlot } from "./cmhost.ts";
import { declMatches } from "./edits.ts";

type Io = { url: (e: Entry, rel: string) => string; warn: (e: Entry, message: string) => void };
type Item = { rev: string; entry: Entry; decls: LanguageDecl[]; loads: Map<LanguageDecl, Promise<LanguageSupport | never[]>>; undo: (() => void)[]; free: (() => void)[] };
const items = new Map<string, Item>();
let io: Io;
/** Groessere Dateien bleiben reiner Text (wie huge(); lange Zeilen faerbt textmate.ts nur teilweise). */
const MAX_TEXT = 1_000_000;

function find(path: string): [Item, LanguageDecl] | null {
  if (hasGrammar(path)) return null;
  // Beanspruchen zwei dieselbe Datei, gewinnt die kleinere id (auch nach Update oder Neuinstallation).
  for (const id of [...items.keys()].sort()) {
    const item = items.get(id)!;
    const d = item.decls.find((d) => declMatches(d, path));
    if (d) return [item, d];
  }
  return null;
}

/** Faerbt eine beigetragene Sprache diese Datei? (Dann kein Hinweis "ohne Highlighting".) */
export const declaredFor = (path: string, length: number) => length <= MAX_TEXT && !!find(path);

function load(item: Item, d: LanguageDecl) {
  let p = item.loads.get(d);
  if (p) return p;
  const text = async (rel: string) => {
    // Ein 404 von plugin:// hat keine CORS-Header: fetch wirft dann selbst.
    const res = await fetch(io.url(item.entry, rel)).catch(() => null);
    if (!res?.ok) throw new Error(t("Datei fehlt: {path}", { path: rel }));
    return res.text();
  };
  p = (async () => {
    const { textmateLanguage } = await import("./textmate.ts");
    const grammars: Record<string, string> = {};
    let configuration: string | undefined;
    const problem = (e: unknown) => io.warn(item.entry, `${d.title}: ${e instanceof Error ? e.message : String(e)}`);
    // Grammatik und Konfiguration scheitern unabhaengig voneinander.
    if (d.grammar) {
      try {
        const g = d.grammar;
        const all = [[g.scopeName, g.path], ...Object.entries(g.embedded ?? {})];
        for (const [scope, rel] of all) grammars[scope] = await text(rel);
      } catch (e) {
        problem(e);
      }
    }
    if (d.configuration) await text(d.configuration).then((c) => (configuration = c), problem);
    const make = (grammar: boolean, config: boolean) =>
      textmateLanguage(
        { id: d.id, scopeName: grammar ? d.grammar?.scopeName : undefined, grammars, configuration: config ? configuration : undefined },
        (e) =>
          problem(e === undefined ? t("Grammatik ist zu langsam, der Rest bleibt ohne Farbe") : t("Grammatik ist fehlerhaft und wurde abgeschaltet: {error}", { error: e instanceof Error ? e.message : String(e) })),
        item.free,
      );
    const useGrammar = !!d.grammar && d.grammar.scopeName in grammars;
    try {
      return await make(useGrammar, true);
    } catch (e) {
      problem(e);
      // Eines von beiden ist kaputt: das andere behalten.
      return await make(useGrammar, false).catch(() => make(false, true).catch(() => [] as never[]));
    }
  })()
    .catch((e) => {
      io.warn(item.entry, String(e));
      return [] as never[];
    })
    .finally(() => {
      // Inzwischen entfernt: gleich wieder freigeben.
      if (items.get(item.entry.manifest!.id) !== item) release(item);
    });
  item.loads.set(d, p);
  return p;
}

const release = (item: Item) => item.free.splice(0).forEach((f) => f());

/** Sprache fuer Ansichten ausserhalb der Editor-Tabs (Peek); null = keine beigetragene. */
export async function declaredLanguage(path: string): Promise<LanguageSupport | never[] | null> {
  const hit = find(path);
  return hit ? load(...hit) : null;
}

/** An die eingeschalteten Erweiterungen anpassen (host.sync); mehrfach aufrufbar. */
export function syncLanguages(list: Entry[], wiring: Io) {
  io = wiring;
  const want = new Map(list.filter((e) => e.source === "plugin").map((e) => [e.manifest!.id, e]));
  let changed = false;
  for (const [id, item] of items) {
    if (want.get(id)?.rev === item.rev) continue;
    items.delete(id);
    for (const undo of item.undo) undo();
    release(item);
    changed = true;
  }
  for (const [id, entry] of want) {
    const decls = (entry.manifest!.contributes.languages ?? []).filter((d) => d.grammar || d.configuration);
    if (items.has(id) || !decls.length) continue;
    const item: Item = { rev: entry.rev ?? "", entry, decls, loads: new Map(), undo: [], free: [] };
    items.set(id, item);
    changed = true;
    const slot = cmSlot(id);
    for (const d of decls)
      item.undo.push(slot.addLang((path, length) => length <= MAX_TEXT && find(path)?.[1] === d, () => load(item, d), true));
  }
  // Wer dieselbe Dateiart beansprucht wie eine geaenderte Erweiterung, muss neu pruefen, ob er jetzt gilt.
  if (changed) for (const id of items.keys()) cmSlot(id).refresh();
}
