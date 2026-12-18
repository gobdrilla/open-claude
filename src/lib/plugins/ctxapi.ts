// ctx.fs, ctx.ui, ctx.preview und ctx.cm der Plugin-API v2 (Vertrag: atelier-editor.d.ts). ctx.editor steht in editorapi.ts.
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
import { buttonVariants, inputClass, paneBar } from "$lib/atelier-ui";
import { answer, confirm, confirming } from "../confirm.svelte.ts";
import { fs, previewUrl } from "../files.ts";
import { poll } from "../editor.svelte.ts";
import { t } from "../i18n.ts";
import { plugin as cmSlot } from "./cmhost.ts";
import { docOf } from "./editorapi.ts";
import { pick, prompt, track } from "./ui.svelte.ts";
import type { CmApi, FsApi, InProject, PreviewApi, UiApi, Disposable } from "./atelier-editor";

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
      // Zeilenende und BOM einer vorhandenen Datei bleiben; ohne Vorlage LF ohne BOM. Text kommt mit LF (CRLF/CR vom Plugin normalisieren).
      const old = await fs.read(r, path).catch(() => null);
      await fs.write(r, path, text.replace(/\r\n?/g, "\n"), old?.crlf ?? false, old?.bom ?? false, null, true);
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

export function uiApi(pid: string, alive: () => void, notify: UiApi["notify"]): UiApi {
  return {
    classes: {
      button: (o) => buttonVariants({ variant: o?.variant, size: o?.size }),
      input: inputClass,
      paneBar,
    },
    notify: (m, kind) => (alive(), notify(m, kind)),
    confirm(message, o) {
      alive();
      const p = confirm(message, o?.ok ?? t("OK"), o?.title ?? t("Sicher?"), { tone: o?.danger ? "destructive" : "default" });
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

export function cmApi({ alive }: Common, pid: string, own: (undo: () => void) => Disposable, declLang: (id: string) => { extensions?: string[]; filenames?: string[] }): CmApi {
  const slot = cmSlot(pid);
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
      return own(slot.addLang({ extensions, filenames }, () => Promise.resolve(load())));
    },
  };
}
