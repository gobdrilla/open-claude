// Die beim Server geoeffneten Dokumente eines Clients. Sie leben hier, nicht an der View: der Editor baut sie bei jedem Tabwechsel
// neu auf, eine abgebaute View schliesst das Dokument beim Server nicht. didClose erst, wenn der Tab zugeht (attach.ts).
import { ChangeSet, LSPPlugin, Text, Workspace, type EditorView, type LSPClient, type WorkspaceFile } from "./cm.ts";
import { unpublish } from "./diagnostics.ts";
import { ctx } from "./host.ts";
import { serverFor } from "./servers.ts";
import { fileUri, uriPath } from "./uri.ts";

/** mtime: nur bei im Hintergrund geoeffneten Dateien (projektweite Probleme), zum Abgleich mit der Platte. */
export type File = WorkspaceFile & { path: string; view: EditorView | null; stale: boolean; pending?: Text; mtime?: number };

const lines = (text: string) => Text.of(text.split("\n"));

export class StoreWorkspace extends Workspace {
  files: File[] = [];

  constructor(
    client: LSPClient,
    readonly project: string,
  ) {
    super(client);
  }

  byPath(path: string) {
    return this.files.find((f) => f.path === path) ?? null;
  }

  // Server kodieren URIs teils anders (c%3A): ueber den Pfad vergleichen.
  getFile(uri: string) {
    const p = uriPath(this.project, uri);
    return p === null ? null : this.byPath(p);
  }

  /** Von der View (LSPPlugin). Beim Verschieben eines Tabs kommt die neue teils vor dem Abbau der alten: die juengste zaehlt. */
  openFile(uri: string, languageId: string, view: EditorView) {
    const f = this.getFile(uri);
    if (f) {
      f.view = view;
      // Neue View aus einem Snapshot: ihr Plugin kennt nur Aenderungen ab jetzt, darum einmal ganz senden.
      if (!view.state.doc.eq(f.doc)) this.resend(f);
      return;
    }
    const path = uriPath(this.project, uri);
    if (path !== null) this.add(uri, path, languageId, view.state.doc, view);
  }

  /** Ohne Editor oeffnen, damit der Server die Datei prueft (projektweite Probleme, Claudes Werkzeug). */
  openBackground(path: string, text: string, mtime: number) {
    if (this.byPath(path)) return;
    this.add(fileUri(this.project, path), path, serverFor(path)?.languageId ?? "", lines(text), null, mtime);
  }

  private add(uri: string, path: string, languageId: string, doc: Text, view: EditorView | null, mtime?: number) {
    const file: File = { uri, path, languageId, version: 0, doc, view, stale: false, mtime, getView: () => file.view };
    this.files.push(file);
    this.client.didOpen(file);
  }

  closeFile(uri: string, view: EditorView) {
    const f = this.getFile(uri);
    if (!f || f.view !== view) return;
    f.view = null;
    // Ungesendete Tastendruecke sterben mit dem Plugin: Stand merken und gleich nachreichen.
    if (!view.state.doc.eq(f.doc)) this.resend(f, view.state.doc);
  }

  /** Stand, den der Server haben soll: Ungespeichertes aus dem Tab, sonst die Platte; null: nicht lesbar. */
  async textOf(path: string): Promise<string | null> {
    const doc = ctx.editor.documents().find((d) => d.project === this.project && d.path === path);
    return doc?.dirty ? doc.text() : ctx.fs.read(path, { project: this.project }).catch(() => null);
  }

  /**
   * Hintergrund-Dateien auf den Stand der Platte bringen: geaendert neu einlesen, geloescht schliessen. Vor Anfragen, deren Antwort
   * Positionen in anderen Dateien nennt (Claudes Werkzeug, Umbenennen, Quick-Fix), sonst lehnt
   * applyWorkspaceEdit sie ab. Ungespeicherte Tabs ohne Editor behalten ihren Puffer.
   */
  async fromDisk(): Promise<void> {
    const c = ctx;
    const { project } = this;
    const dirty = new Set(c.editor.documents().flatMap((d) => (d.project === project && d.dirty ? [d.path] : [])));
    const bg = this.files.filter((f) => f.mtime !== undefined && !f.view && !dirty.has(f.path));
    if (!bg.length) return;
    const times = await c.fs.mtimes(bg.map((f) => f.path), { project }).catch(() => null);
    if (!times || ctx !== c) return;
    for (const [i, f] of bg.entries()) {
      const m = times[i];
      if (m === null) {
        this.close(f.path);
        unpublish(project, f.path);
      } else if (m !== f.mtime) {
        const text = await c.fs.read(f.path, { project }).catch(() => null);
        if (text === null || ctx !== c) continue;
        f.mtime = m;
        this.setText(f, text);
      }
    }
    this.client.sync();
  }

  /** Neuer Text eines Dokuments, dessen Editor gerade nicht zu sehen ist. */
  setText(f: File, text: string) {
    this.resend(f, lines(text));
  }

  private resend(f: File, pending?: Text) {
    f.pending = pending;
    f.stale = true;
    queueMicrotask(() => this.client.sync());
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
    const path = uriPath(this.project, uri);
    if (path === null) return null;
    try {
      const doc = lines(await ctx.fs.read(path, { project: this.project }));
      return { uri, languageId: serverFor(path)?.languageId ?? "", version: 0, doc, getView: () => null };
    } catch {
      return null;
    }
  }

  /** Gehe zu Definition/Referenz in anderer Datei: Tab oeffnen und warten, bis dessen Editor angebunden ist. */
  async displayFile(uri: string): Promise<EditorView | null> {
    const path = uriPath(this.project, uri);
    if (path === null) return null;
    await ctx.editor.open(path, { project: this.project });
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
