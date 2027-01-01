// ctx.fs, ctx.process, ctx.ui, ctx.preview und ctx.cm der Plugin-API v2 (Vertrag: atelier-editor.d.ts). ctx.editor steht in editorapi.ts.
// Alle Projektangaben laufen durch `project` (nur Projekte mit offenem Editor); Pfadpruefungen bleiben bei den Rust-Commands.
import * as cmState from "@codemirror/state";
import * as cmView from "@codemirror/view";
import * as cmLanguage from "@codemirror/language";
import * as cmCommands from "@codemirror/commands";
import * as cmAutocomplete from "@codemirror/autocomplete";
import * as cmLint from "@codemirror/lint";
import * as cmSearch from "@codemirror/search";
import * as cmLspClient from "@codemirror/lsp-client";
import * as lezerHighlight from "@lezer/highlight";
import { Channel, invoke } from "@tauri-apps/api/core";
import { buttonVariants, inputClass, paneBar } from "$lib/atelier-ui";
import { answer, confirm, confirming } from "../confirm.svelte.ts";
import { fs, KONFLIKT, previewUrl } from "../files.ts";
import { poll } from "../editor.svelte.ts";
import { LANG, t } from "../i18n.ts";
import { plugin as cmSlot } from "./cmhost.ts";
import { docOf } from "./editorapi.ts";
import { pick, prompt, track } from "./ui.svelte.ts";
import { mountMarkdown } from "./markdown.svelte.ts";
import { gitChanges, language, theme } from "../components/editor/cm.ts";
import { folding } from "../components/editor/folds.ts";
import { declaredLanguage } from "./declared.ts";
import { declMatches } from "./edits.ts";
import type { CmApi, Doc, FsApi, InProject, Listen, PreviewApi, ProcessApi, RpcProcess, SpawnOptions, TextProcess, UiApi, Disposable } from "./atelier-editor";
import { sender, stream } from "./stream.ts";

type Common = { alive: () => void; project: (opts?: InProject) => string };

export function fsApi({ alive, project }: Common): FsApi {
  return {
    async read(path, opts) {
      alive();
      return (await fs.read(project(opts), path)).content;
    },
    async write(path, text, opts) {
      alive();
      const r = project(opts);
      const lf = (s: string) => s.replace(/\r\n?/g, "\n");
      // Zeilenende und BOM einer vorhandenen Datei bleiben; ohne Vorlage LF ohne BOM. Text kommt mit LF (CRLF/CR vom Plugin normalisieren).
      const old = await fs.read(r, path).catch(() => null);
      const expect = opts?.expect;
      const changed = () => new Error(t("{path} wurde inzwischen geändert", { path }));
      if (expect !== undefined && old?.content !== lf(expect)) {
        await fs.info(r, path); // Unerlaubter Pfad: dessen Fehler statt "geaendert".
        throw changed();
      }
      // Fehlende Ordner anlegen (jede Stufe ueber fs.create, das den Pfad wie alle fs-Commands auf das Projekt beschraenkt).
      const parts = path.split("/").slice(0, -1);
      for (let i = 1; i <= parts.length; i++) {
        const dir = parts.slice(0, i).join("/");
        const info = await fs.info(r, dir);
        if (info && !info.dir) throw new Error(t("{path} ist eine Datei, kein Ordner", { path: dir }));
        // Gleichzeitige Schreibvorgaenge in denselben neuen Ordner: "existiert schon" ist dann kein Fehler.
        if (!info) await fs.create(r, dir, true).catch(async (e) => {
          if (!(await fs.info(r, dir))?.dir) throw e;
        });
      }
      // Mit expect schreibt Rust nur, wenn die mtime noch die vom Lesen ist.
      await fs
        .write(r, path, lf(text), old?.crlf ?? false, old?.bom ?? false, expect === undefined ? null : old!.mtime, expect === undefined)
        .catch((e) => Promise.reject(String(e) === KONFLIKT ? changed() : e));
      // Ist die Datei offen, zieht das Polling den Tab nach (oder meldet einen Konflikt bei ungespeicherten Aenderungen).
      await poll(r);
    },
    async list(dir, opts) {
      alive();
      return (await fs.list(project(opts), dir)).map(({ name, dir }) => ({ name, dir }));
    },
    files(opts) {
      alive();
      return fs.files(project(opts));
    },
    async stat(path, opts) {
      alive();
      return fs.info(project(opts), path);
    },
    async mtimes(paths, opts) {
      alive();
      // fs_stat liest "" als Projektordner und meldet Unerlaubtes als null.
      return fs.stat(project(opts), paths);
    },
  };
}

// rpc: alle Nachrichten eines Reads auf einmal (weniger evals bei vielen kleinen Nachrichten).
type ProcMsg = { t: "out" | "err"; d: string } | { t: "rpc"; d: string[] } | { t: "exit"; code: number | null };

// Marke dieser Seite: Rust nimmt nur spawns der zuletzt angemeldeten Seite an (siehe plugin_proc_page).
const PAGE = crypto.randomUUID();
/** Rust-Fehler, wenn eine andere Seite angemeldet ist (plugin_proc.rs STALE_PAGE). */
const STALE_PAGE = "stale-page";
let page: Promise<void> | undefined;

/** Seite bei Rust anmelden (initPlugins beim Start, sonst vor dem ersten spawn); ein Fehlschlag wird beim naechsten Mal wiederholt. */
export function registerPage(again = false): Promise<void> {
  if (!page || again) page = invoke<void>("plugin_proc_page", { page: PAGE }).catch((e) => ((page = undefined), Promise.reject(e)));
  return page;
}

/** Programme ueber Rust (plugin_proc.rs); Rust prueft Manifest-Recht, Projekt und Freigabe und fragt selbst. */
export function processApi({ alive, project }: Common, pid: string, own: (undo: () => void) => Disposable): Omit<ProcessApi, "servers" | "onDidChangeServers"> {
  type Args = SpawnOptions & { mode?: "text" | "jsonrpc" };
  async function run(opts: Args, command: string, args: Record<string, unknown>): Promise<TextProcess & RpcProcess> {
    alive();
    const out = stream();
    const err = stream();
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((ok) => (exit = ok));
    const on = (m: ProcMsg) => {
      if (m.t === "exit") exit(m.code);
      else if (m.t === "rpc") m.d.forEach(out.push);
      else (m.t === "out" ? out : err).push(m.d);
    };
    // Je Versuch ein neuer Channel: einen abgelehnten raeumt Tauri beim Drop in Rust ab (end), spaetere Nachrichten gingen verloren.
    const start = () => invoke<number>(command, { page: PAGE, repo: project(opts), ...args, askAgain: opts.askAgain === true, on: new Channel<ProcMsg>(on) });
    await registerPage();
    // Eine verspaetete Anmeldung der alten Seite (Reload waehrend ihres invoke) hat uns verdraengt: neu anmelden, einmal wiederholen.
    // Rust prueft die Seite vor der Freigabefrage, es gibt also keinen zweiten Dialog.
    const id = await start().catch(async (e) => {
      if (String(e) !== STALE_PAGE) throw e;
      await registerPage(true);
      return start();
    });
    // Ab dem Ende (auch exited: es gibt `d` frei) wird nichts mehr an stdin versucht.
    let gone = false;
    const kill = () => {
      gone = true;
      void invoke("plugin_proc_kill", { id }).catch(() => {});
    };
    // Waehrend des Starts ausgeschaltet (z. B. Freigabedialog offen): der Prozess gehoert niemandem mehr.
    try {
      alive();
    } catch (e) {
      kill();
      throw e;
    }
    const d = own(kill);
    const queue = sender(() => gone, (e) => console.error(`[${pid}]`, e));
    const send = (cmd: string, args: { data?: string }) => {
      if (gone || queue(args.data?.length ?? 0, () => invoke<void>(cmd, { id, ...args }))) return;
      // Verwerfen machte z. B. einen Language-Server dauerhaft falsch: lieber beenden und sagen, warum.
      const why = t("Beendet: Das Programm liest seine Eingabe nicht, es warten zu viele Daten.");
      console.error(`[${pid}]`, why);
      err.push(why + "\n");
      kill();
    };
    void exited.then(() => d.dispose());
    return {
      onStdout: out.listen,
      onMessage: out.listen,
      onStderr: err.listen,
      exited,
      write: (text) => send("plugin_proc_send", { data: text }),
      send: (json) => send("plugin_proc_send", { data: json }),
      end: () => send("plugin_proc_end", {}),
      dispose: () => d.dispose(),
    };
  }
  const spawn = (opts: Args) =>
    run(opts, "plugin_spawn", { plugin: pid, command: opts.command, args: opts.args ?? [], cwd: opts.cwd ?? "", env: opts.env ?? {}, rpc: opts.mode === "jsonrpc" });
  const access = (plugin: string, server: string | null, opts?: InProject) => (alive(), invoke<"granted" | "denied" | "unasked">("plugin_access", { plugin, server, repo: project(opts) }));
  return {
    spawn,
    async access(opts) {
      return access(pid, null, opts);
    },
    async serverAccess(plugin, server, opts) {
      return access(plugin, server, opts);
    },
    // command nur fuer die Typen: Rust liest ihn aus dem Manifest.
    spawnServer: (plugin, server, opts) => run({ command: "", ...opts }, "plugin_spawn_server", { plugin, server }),
    async which(name, opts) {
      alive();
      return invoke<string | null>("plugin_which", { plugin: pid, repo: project(opts), name, dirs: opts?.dirs ?? [], local: opts?.local !== false });
    },
  };
}

export function previewApi({ alive, project }: Common): PreviewApi {
  return {
    url(path, opts) {
      alive();
      return previewUrl(project(opts), path, opts?.version);
    },
  };
}

export function uiApi(pid: string, alive: () => void, own: (undo: () => void) => Disposable, notify: UiApi["notify"]): UiApi {
  return {
    classes: {
      button: (o) => buttonVariants({ variant: o?.variant, size: o?.size }),
      input: inputClass,
      paneBar,
    },
    locale: LANG,
    markdown(el, text, opts) {
      alive();
      if (!(el instanceof Element)) throw new TypeError(t("markdown: el muss ein Element sein"));
      const str = (v: unknown) => {
        if (typeof v !== "string") throw new TypeError(t("markdown: text und root müssen Zeichenketten sein"));
        return v;
      };
      const view = mountMarkdown(el, str(text), opts?.root === undefined ? undefined : str(opts.root), (href) => {
        try {
          opts?.onLink?.(href);
        } catch (e) {
          console.error(`[${pid}]`, e);
        }
      });
      const d = own(view.destroy);
      return {
        // Nach dispose schreibt update nur noch in den Zustand einer ausgehaengten Anzeige.
        update: (text, root) => view.update(str(text), root === undefined ? undefined : str(root)),
        dispose: () => d.dispose(),
      };
    },
    notify: (m, kind) => (alive(), notify(m, kind)),
    confirm(message, o) {
      alive();
      const p = confirm(message, o?.ok ?? t("OK"), o?.title ?? t("Sicher?"), { tone: o?.danger ? "destructive" : "default", items: o?.items });
      // Beim Ausschalten: die offene Frage (und nur diese) mit "nein" schliessen.
      const q = confirming.q;
      return p.finally(track(pid, () => confirming.q === q && answer(false)));
    },
    prompt: (title, o) => (alive(), prompt(pid, title, o)),
    async pick(items, o) {
      alive();
      const list = await items;
      alive();
      return pick(pid, list, o);
    },
  };
}

export function cmApi(
  { alive }: Common,
  pid: string,
  own: (undo: () => void) => Disposable,
  declLang: (id: string) => { extensions?: string[]; filenames?: string[] },
  broken: () => void,
): CmApi {
  const slot = cmSlot(pid, broken);
  return {
    state: cmState,
    view: cmView,
    language: cmLanguage,
    commands: cmCommands,
    autocomplete: cmAutocomplete,
    lint: cmLint,
    search: cmSearch,
    highlight: lezerHighlight,
    lspClient: cmLspClient,
    gitChanges,
    registerExtension(ext) {
      alive();
      const d = own(
        slot.add((repo, path) => {
          if (typeof ext !== "function") return ext;
          const doc = docOf(repo, path);
          return doc ? ext(doc) : null;
        }),
      );
      return { dispose: () => d.dispose(), refresh: () => (alive(), slot.refresh()) };
    },
    registerLanguage(id, load) {
      alive();
      const { extensions, filenames } = declLang(id);
      return own(slot.addLang((path) => declMatches({ extensions, filenames }, path), () => Promise.resolve(load())));
    },
    async highlighting(path) {
      alive();
      const lang = await language(path)
        .then(async (core) => core ?? (await declaredLanguage(path)))
        .catch((e) => (console.error(`[${pid}]`, e), null));
      return [theme, lang ?? []];
    },
    registerFolding(provide) {
      alive();
      let version = 0;
      // Je Dokument dieselbe Extension: eine neue Instanz verwarf die Bereiche bei jedem refresh().
      const made = new WeakMap<Doc, cmState.Extension>();
      const d = own(
        slot.add((repo, path) => {
          const doc = docOf(repo, path);
          if (!doc) return null;
          let ext = made.get(doc);
          if (!ext) {
            ext = folding(
              async (view) => {
                const asked = view.state.doc;
                const ranges = await provide(doc);
                return Array.isArray(ranges) ? { doc: asked, ranges } : null;
              },
              () => version,
            );
            made.set(doc, ext);
          }
          return ext;
        }),
      );
      return { dispose: () => d.dispose(), refresh: () => (alive(), version++, slot.refresh()) };
    },
  };
}
