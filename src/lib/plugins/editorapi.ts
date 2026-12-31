// ctx.editor der Plugin-API v2 (Vertrag: atelier-editor.d.ts): Dokumente, Ereignisse, Edits, Befunde, Symbole.
// Der Editor-Kern meldet ueber `hooks` (bus.ts); hier laufen die Listener der Plugins. Fehler eines Listeners werden nur geloggt.
import { ChangeSet, Text, Transaction } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { SvelteSet } from "svelte/reactivity";
import { t } from "../i18n.ts";
import { active as activeManifests } from "../extensions.svelte.ts";
import { open as openFile, peek, permanent, repos, save, setText, flush, snapshots, snapKey } from "../editor.svelte.ts";
import { span } from "../editor.logic.ts";
import { hooks } from "./bus.ts";
import { viewOf } from "./cmhost.ts";
import { languageIdOf, mergeEdits, validEdits } from "./edits.ts";
import { addProjectCheck, dropPluginDiagnostics, setPluginDiagnostics } from "./diag.svelte.ts";
import type { Doc, EditorApi, InProject, SymbolItem, TextChange } from "./atelier-editor";

/** Wie lange onWillSave-Listener und Symbolquellen antworten duerfen. */
const WILL_SAVE_MS = 2000;
const SYMBOLS_MS = 3000;

type Entry = { doc: Doc; st: { version: number; gone: boolean } };
const docs = new Map<string, Entry>();

const contributed = (code: boolean) => activeManifests().filter((m) => !!m.main === code).flatMap((m) => m.contributes.languages ?? []);
// language-data kennt weitere Sprachen: Name klein ohne Leer- und Sonderzeichen ist die ID (siehe LanguageDecl).
const byData = (file: string) => LanguageDescription.matchFilename(languages, file)?.name.toLowerCase().replace(/[^a-z0-9]/g, "");
export const languageOf = (path: string) => languageIdOf(path, contributed(true), byData, contributed(false));

function entry(repo: string, path: string): Entry {
  const key = snapKey(repo, path);
  let e = docs.get(key);
  if (!e) {
    const st = { version: 0, gone: false };
    const file = () => {
      const f = st.gone ? undefined : peek(repo)?.files[path];
      if (!f) throw new Error(t("Das Dokument ist geschlossen"));
      return f;
    };
    const doc: Doc = {
      project: repo,
      path,
      get languageId() {
        file();
        return languageOf(path);
      },
      get version() {
        return st.version;
      },
      get dirty() {
        return file().dirty;
      },
      text() {
        const f = file();
        flush(repo, path);
        return f.text;
      },
    };
    docs.set(key, (e = { doc, st }));
  }
  return e;
}

/** Offenes Dokument oder undefined (Datei nicht geladen, Viewer-Tab). */
export const docOf = (repo: string, path: string): Doc | undefined => (peek(repo)?.files[path] ? entry(repo, path).doc : undefined);
/** Alle offenen Dokumente aller Projekte. */
export const allDocs = (): Doc[] => repos().flatMap((r) => Object.keys(peek(r)?.files ?? {}).map((p) => entry(r, p).doc));

// --- Ereignisse ------------------------------------------------------------------------------------------------------

type Fn<T> = (e: T) => void;
const L = {
  active: new Set<Fn<Doc | undefined>>(),
  open: new Set<Fn<Doc>>(),
  close: new Set<Fn<Doc>>(),
  change: new Set<Fn<{ doc: Doc; changes: ChangeSet }>>(),
  save: new Set<Fn<Doc>>(),
  willSave: new Set<(doc: Doc) => Promise<TextChange[] | void> | TextChange[] | void>(),
};
const fire = <T>(set: Set<Fn<T>>, e: T) => {
  for (const f of [...set])
    try {
      f(e);
    } catch (err) {
      console.error(err);
    }
};
const timeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error("Zeitüberschreitung")), ms))]);

/** Von EditorView: aktiver Tab hat gewechselt (repo null: Editor nicht mehr sichtbar). Meldet nur echte Wechsel. */
let lastActive = "";
export function notifyActive(repo: string | null): void {
  const d = activeDoc(repo);
  const key = d ? snapKey(d.project, d.path) : "";
  if (key === lastActive) return;
  lastActive = key;
  fire(L.active, d);
}
const activeDoc = (repo: string | null): Doc | undefined => {
  const s = repo ? peek(repo) : undefined;
  return s?.active && s.files[s.active] ? entry(repo!, s.active).doc : undefined;
};

/** Haken des Editor-Kerns einhaengen; onOpen: z. B. Aktivierung nach Sprache. */
export function initEditorHooks(onOpen: (doc: Doc) => void): void {
  hooks.open = (repo, path) => {
    const d = entry(repo, path).doc;
    onOpen(d);
    fire(L.open, d);
  };
  hooks.close = (repo, path) => {
    const e = docs.get(snapKey(repo, path));
    if (!e) return;
    fire(L.close, e.doc);
    e.st.gone = true;
    docs.delete(snapKey(repo, path));
  };
  hooks.change = (repo, path, changes) => {
    const e = entry(repo, path);
    e.st.version++;
    if (L.change.size) fire(L.change, { doc: e.doc, changes });
  };
  hooks.reloaded = (repo, path, old, text) => hooks.change!(repo, path, ChangeSet.of(span(old, text), old.length));
  hooks.save = (repo, path) => L.save.size && fire(L.save, entry(repo, path).doc);
  hooks.willSave = async (repo, path) => {
    if (!L.willSave.size) return;
    const e = entry(repo, path);
    const v = e.st.version;
    const text = e.doc.text();
    const answers = await Promise.all(
      [...L.willSave].map((f) =>
        timeout(
          Promise.resolve().then(() => f(e.doc)),
          WILL_SAVE_MS,
        ).catch((err) => void console.error(err)),
      ),
    );
    // Inzwischen weitergetippt (oder geschlossen): die Positionen stimmen nicht mehr.
    if (e.st.version !== v || e.st.gone) return;
    const edits = mergeEdits(text.length, answers);
    if (edits.length) await applyEdits(repo, path, edits);
  };
  hooks.drop = dropPluginDiagnostics;
}

// --- Aenderungen -----------------------------------------------------------------------------------------------------

/** Aenderungen in den Puffer: ueber die View (Undo), sonst in den gespeicherten Zustand, sonst nur in den Text. false = passt nicht. */
export async function applyEdits(repo: string, path: string, changes: TextChange[]): Promise<boolean> {
  // Mikrotask: ein Aufruf aus einem Ereignis des Editors laeuft sonst mitten im Update (CodeMirror wirft dann).
  await Promise.resolve();
  const f = peek(repo)?.files[path];
  if (!f) return false;
  flush(repo, path);
  if (!validEdits(f.text.length, changes)) return false;
  const key = snapKey(repo, path);
  const spec = changes.map((c) => ({ from: c.from, to: c.to, insert: c.insert }));
  const view = viewOf(key);
  if (view) {
    view.dispatch({ changes: spec, annotations: isolateHistory.of("full") });
    return true;
  }
  const snap = snapshots.get(key);
  let tr;
  if (snap) {
    // Wurde die Datei seit dem Abbau der View nachgeladen, passt der Zustand nicht mehr zu f.text: erst angleichen (wie CodePane).
    const old = snap.state.doc.toString();
    const state = old === f.text ? snap.state : snap.state.update({ changes: span(old, f.text), annotations: [isolateHistory.of("full"), Transaction.remote.of(true)] }).state;
    tr = state.update({ changes: spec, annotations: isolateHistory.of("full") });
    snapshots.set(key, { ...snap, state: tr.state });
  }
  const cs = tr?.changes ?? ChangeSet.of(spec, f.text.length);
  setText(repo, path, cs.apply(Text.of(f.text.split("\n"))).toString());
  permanent(repo, path);
  hooks.change?.(repo, path, cs);
  return true;
}

// --- Symbole fuer Quick Open -----------------------------------------------------------------------------------------

type Provider = Parameters<EditorApi["registerSymbols"]>[0];
/** Reaktiv: eine offene Schnellsuche fragt neu, wenn eine Erweiterung erst danach startet. */
const providers = new SvelteSet<Provider>();

const hit = (s: SymbolItem) => ({ path: s.path, name: s.name, container: s.container ?? "", line: s.line, col: Math.max(0, s.col - 1) });
async function ask(call: (p: Provider) => Promise<SymbolItem[]> | undefined) {
  const lists = await Promise.all(
    [...providers].map((p) =>
      timeout(Promise.resolve(call(p) ?? []), SYMBOLS_MS).catch((e) => (console.error(e), [] as SymbolItem[])),
    ),
  );
  return lists.flat().map(hit);
}
export type SymHit = ReturnType<typeof hit>;
export const hasSymbols = () => providers.size > 0;
/** Symbole der Plugins fuer Quick Open "@" bzw. "#" (col ab 0). */
export const pluginDocumentSymbols = (repo: string, path: string) => {
  const d = docOf(repo, path);
  return d ? ask((p) => p.document?.(d)) : Promise.resolve([]);
};
export const pluginWorkspaceSymbols = (repo: string, query: string) => ask((p) => p.workspace?.(query, repo));

// --- Fassade ---------------------------------------------------------------------------------------------------------

type Helpers = {
  /** Meldet an und liefert das Disposable; raeumt beim Ausschalten auf. */
  own: (undo: () => void) => { dispose(): void };
  alive: () => void;
  project: (opts?: InProject) => string;
  current: () => string | null;
  plugin: string;
  /** Nummer der Aktivierung (siehe diag.svelte.ts). */
  inst: number;
  /** Wirft, wenn der Befehl nicht im Manifest steht. */
  command: (id: string) => void;
};

export function editorApi({ own, alive, project, current, plugin, inst, command }: Helpers): Omit<EditorApi, "registerViewer"> {
  const sub =
    <T>(set: Set<Fn<T>>) =>
    (f: Fn<T>) => {
      alive();
      set.add(f);
      return own(() => set.delete(f));
    };
  return {
    active: () => activeDoc(current()),
    documents: allDocs,
    languageId: languageOf,
    onDidChangeActive: sub(L.active),
    onDidOpen: sub(L.open),
    onDidClose: sub(L.close),
    onDidChange: sub(L.change),
    onDidSave: sub(L.save),
    onWillSave(listener) {
      alive();
      L.willSave.add(listener);
      return own(() => L.willSave.delete(listener));
    },
    async open(path, opts) {
      alive();
      const r = project(opts);
      // Der Vertrag zaehlt Spalten ab 1, der Editor ab 0.
      await openFile(r, path, opts?.line, opts?.col === undefined ? undefined : Math.max(0, opts.col - 1));
      return docOf(r, path);
    },
    edit(path, changes, opts) {
      alive();
      return applyEdits(project(opts), path, changes);
    },
    save(path, opts) {
      alive();
      const r = project(opts);
      return peek(r)?.files[path] ? save(r, path) : Promise.resolve(false);
    },
    setDiagnostics(path, items, opts) {
      alive();
      for (const d of items) if (d.command !== undefined) command(d.command);
      setPluginDiagnostics(project(opts), path, plugin, items, inst);
    },
    registerProjectCheck(check) {
      alive();
      const c = addProjectCheck(plugin, async (p) => {
        const answer = await check(p);
        if (answer?.command !== undefined) command(answer.command);
        return answer;
      });
      const d = own(c.remove);
      return { dispose: () => d.dispose(), refresh: () => (alive(), c.refresh()) };
    },
    registerSymbols(p) {
      alive();
      providers.add(p);
      return own(() => providers.delete(p));
    },
  };
}
