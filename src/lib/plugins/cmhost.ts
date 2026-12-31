// CodeMirror-Anbindung der Plugins (ctx.cm): je Plugin EIN Compartment, das in jedem Editor liegt, auch in gespeicherten
// Zustaenden ohne View (snapshots). Aendert sich, was ein Plugin beitraegt (anmelden, refresh, ausschalten), gleicht apply() beide an.
// Ein Zustand ohne das Compartment (vor dem Einschalten erzeugt) bekommt es per appendConfig; danach reicht reconfigure.
import { Compartment, Prec, StateEffect, type EditorState, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { peek, snapshots } from "../editor.svelte.ts";
import { foreign } from "./cmprobe.ts";

type Item = { make: (repo: string, path: string) => Extension | null };
type Match = (path: string, length: number) => boolean;
/** low: ohne Prec.high (deklarative Sprachen; registerLanguage mit Code geht vor). */
type Lang = { match: Match; load: () => Extension | Promise<Extension>; low?: boolean; ext?: Extension; started?: boolean };
/** broken: meldet einen Beitrag mit fremdem CodeMirror, je Aktivierung einmal. */
type Slot = { comp: Compartment; items: Set<Item>; langs: Set<Lang>; broken?: () => void };

const slots = new Map<string, Slot>();
/** Offene Views nach snapKey ("<projekt>\n<pfad>"), von CodePane gemeldet. */
const views = new Map<string, EditorView>();

export const trackView = (key: string, v: EditorView) => void views.set(key, v);
export const untrackView = (key: string) => void views.delete(key);
export const viewOf = (key: string) => views.get(key);

const slot = (pid: string): Slot => {
  let s = slots.get(pid);
  if (!s) slots.set(pid, (s = { comp: new Compartment(), items: new Set(), langs: new Set() }));
  return s;
};

/** Beitrag eines Plugins fuer eine Datei; ein Fehler in einer Fabrik trifft nur diese. Sprachen laden beim ersten passenden Dokument. */
function compose(pid: string, s: Slot, repo: string, path: string): Extension[] {
  const out: Extension[] = [];
  // Nur den kaputten Beitrag auslassen: in EditorState.create liesse er den ganzen Editor leer.
  const add = (e: Extension) => {
    if (!foreign(e)) return void out.push(e);
    console.error(`[${pid}] CodeMirror ist mitgebuendelt, Beitrag ausgelassen`);
    s.broken?.();
    s.broken = undefined;
  };
  for (const it of s.items) {
    try {
      const e = it.make(repo, path);
      if (e) add(e);
    } catch (e) {
      console.error(`[${pid}]`, e);
    }
  }
  for (const l of s.langs) {
    if (!l.match(path, peek(repo)?.files[path]?.text.length ?? 0)) continue;
    if (l.ext) add(l.low ? l.ext : Prec.high(l.ext));
    else if (!l.started) {
      l.started = true;
      // Spaeter fertig: alle Editoren des Plugins neu zusammenstellen.
      Promise.resolve()
        .then(l.load)
        .then(
          (e) => ((l.ext = e), s.langs.has(l) && apply(pid)),
          (e) => console.error(`[${pid}] Sprache`, e),
        );
    }
  }
  return out;
}

/** Compartments aller Plugins mit Beitraegen, fuer EditorState.create in CodePane. */
export function initial(repo: string, path: string): Extension[] {
  return [...slots].filter(([, s]) => s.items.size || s.langs.size).map(([pid, s]) => s.comp.of(compose(pid, s, repo, path)));
}

const split = (key: string): [string, string] => {
  const i = key.indexOf("\n");
  return [key.slice(0, i), key.slice(i + 1)];
};
const effect = (pid: string, s: Slot, state: EditorState, key: string): StateEffect<unknown> => {
  const ext = compose(pid, s, ...split(key));
  return s.comp.get(state) === undefined ? StateEffect.appendConfig.of(s.comp.of(ext)) : s.comp.reconfigure(ext);
};

/** Compartment des Plugins in allen offenen Editoren und gespeicherten Zustaenden neu setzen. */
export function apply(pid: string): void {
  const s = slots.get(pid);
  if (!s) return;
  for (const [key, v] of [...views]) {
    try {
      v.dispatch({ effects: effect(pid, s, v.state, key) });
    } catch (e) {
      console.error(`[${pid}]`, e);
    }
  }
  // Mit lebender View gilt deren Zustand; der Snapshot wird beim Abbau ohnehin ersetzt.
  for (const [key, snap] of [...snapshots]) {
    if (views.has(key)) continue;
    try {
      snapshots.set(key, { ...snap, state: snap.state.update({ effects: effect(pid, s, snap.state, key) }).state });
    } catch (e) {
      console.error(`[${pid}]`, e);
    }
  }
}

/** Beitraege eines Plugins verwalten; add/addLang liefern die Funktion zum Entfernen. */
export function plugin(pid: string, broken?: () => void) {
  const s = slot(pid);
  if (broken) s.broken = broken;
  const reg = <T>(set: Set<T>, v: T) => {
    set.add(v);
    apply(pid);
    return () => {
      if (set.delete(v)) apply(pid);
    };
  };
  return {
    add: (make: Item["make"]) => reg(s.items, { make }),
    addLang: (match: Match, load: Lang["load"], low = false) => reg(s.langs, { match, load, low }),
    refresh: () => apply(pid),
  };
}
