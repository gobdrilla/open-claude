/**
 * Plugin-API v2 von L'Atelier de Claude: oeffentlicher Vertrag fuer Plugins (umgesetzt: editor, commands, panels, settings, storage, fs, process,
 * ui, cm, preview, mcp).
 * Quelle der API-Referenz (TypeDoc) und spaeter des npm-Pakets mit den Typen; kommt deshalb ohne App-Importe aus.
 * Heutiger v1-Loader: src/lib/extensions.logic.ts und src/lib/extensions.svelte.ts.
 *
 * Grundsaetze:
 * - Plugins sind vertraut (Modell A) und laufen im App-Fenster. Systemzugriffe gehen trotzdem nur ueber `ctx`;
 *   Rust bekommt bei jedem Aufruf die pluginId (Protokoll, Freigaben, spaetere Sandbox ohne API-Bruch).
 * - Grenze ehrlich: Plugin-Code teilt sich den JS-Realm mit der App, die pluginId ist nur eine Behauptung. Ein installiertes
 *   Plugin mit `main` kann alles, was die App kann: Dateien schreiben, in Claudes Terminal tippen (also auch Rueckfragen
 *   bestaetigen), Diffs fuer Claude annehmen, die pluginId eines anderen Plugins benutzen. Freigaben und Protokoll schuetzen vor
 *   Versehen und machen sichtbar, wer was startet; die Grenze gegen fremden Code ist die Installation (in Rust bestaetigt).
 * - Sicherheitsdialoge (Install, Update, Projektfreigabe, MCP-Freigabe, Theme-CSS) zeigt Rust in einem eigenen Fenster
 *   ohne Plugins. Die Antwort kommt nie per `invoke` aus dem Haupt-WebView, sonst koennte ein Plugin sie geben.
 * - Alles, was ein Plugin ueber `ctx` anmeldet, liefert ein Disposable und wird beim Ausschalten automatisch entfernt.
 * - Pfade: relativ zum Projekt, mit "/" getrennt, "" ist der Projektordner. `..`, absolute Pfade und `.git` lehnt Rust ab.
 *   Ausnahme: `ctx.plugin.dataDir` und Pfade aus `which` sind absolut.
 * - Positionen im Text sind Offsets in UTF-16-Code-Units (wie JS-Strings und CodeMirror), nicht Bytes und nicht Zeichen;
 *   Zeilen und Spalten zaehlen ab 1, Spalten ebenfalls in UTF-16-Code-Units.
 * - Das Plugin wird aus `plugin://<id>/<version oder Commit-SHA>/<main>` geladen; die Version im Pfad umgeht den Cache nach Updates.
 *
 * Kleinstes Beispiel (manifest.json: commands [{ id: "hallo", title: "Hallo" }], panels [{ id: "info", title: "Info" }]):
 * @example
 * export function activate(ctx) {
 *   let text = "Noch nichts";
 *   ctx.commands.register("hallo", () => {
 *     text = `Aktiv: ${ctx.editor.active()?.path ?? "keine Datei"}`;
 *     ctx.panels.reveal("info");
 *   });
 *   ctx.panels.register("info", (el) => {
 *     const p = document.createElement("p");
 *     p.textContent = text;
 *     el.append(p);
 *     return () => p.remove();
 *   });
 * }
 */

import type * as cmState from "@codemirror/state";
import type * as cmView from "@codemirror/view";
import type * as cmLanguage from "@codemirror/language";
import type * as cmCommands from "@codemirror/commands";
import type * as cmAutocomplete from "@codemirror/autocomplete";
import type * as cmLint from "@codemirror/lint";
import type * as cmSearch from "@codemirror/search";
import type * as cmLspClient from "@codemirror/lsp-client";
import type * as lezerHighlight from "@lezer/highlight";

// ---------------------------------------------------------------------------------------------------------------------
// Manifest

/** Klein, kebab-case, beginnt mit Buchstabe (Teil von git-config-Namen, Panel-IDs und Tool-Praefixen). In v2 hoechstens 16 Zeichen (Claude begrenzt Tool-Namen samt Server-Praefix auf 64). */
export type Id = string;

/** Einstellung, wie in v1. Die App baut daraus die Einstellungsseite des Plugins. */
export interface SettingDecl {
  key: Id;
  type: "string" | "boolean" | "enum";
  title: string;
  description?: string;
  default?: string | boolean;
  /** Nur bei type enum: [Bezeichnung, Wert]. */
  enum?: [string, string][];
  placeholder?: string;
  /** Die App prueft die Eingabe: url-template muss eine http(s)-Adresse ergeben, regex muss kompilieren. */
  format?: "url-template" | "regex";
  /** repo: globaler Wert, pro Projekt ueberschreibbar (lokale git config ocui.ext.<id>.<key>). Standard global. */
  scope?: "global" | "repo";
}

/**
 * Macht Treffer in Commit-Nachrichten zu Links (v1, z. B. Jira). In pattern, prefixes und url setzt `${config:<key>}`
 * Einstellungen ein. In url stehen $0-$9 fuer die Gruppen des Treffers ($1, sonst $0, ist der Schluessel) und %BUGID% fuer den Schluessel.
 */
export interface LinkDecl {
  id: Id;
  title: string;
  pattern: string;
  /** Kommagetrennte Praefixe (z. B. "ABC, OPS"); leer: jeder Treffer. */
  prefixes?: string;
  url: string;
}

/** Befehl in der Befehlspalette. Der Code meldet ihn mit `ctx.commands.register(id, ...)` an. */
export interface CommandDecl {
  /** Lokal im Plugin; global heisst er `<pluginId>.<id>`. */
  id: string;
  title: string;
  /** Lucide-Name, z. B. "play". */
  icon?: string;
}

/**
 * Standard-Tastenkuerzel, wirkt nur im Editor und nicht unter Dialogen. Der User kann es unter Einstellungen > Tastatur
 * (keybindings.json) aendern oder entfernen: { "key": "Alt+J", "command": "plugin:<pluginId>/<befehl>" }, "-plugin:..." entfernt.
 * Seine Regeln und die Kuerzel der App gehen vor.
 */
export interface KeybindingDecl {
  /** Lokale Befehls-ID aus contributes.commands. */
  command: string;
  /** Z. B. "Mod+Shift+V"; Mod = Cmd auf macOS, sonst Strg. Buchstaben und Satzzeichen gelten nach Tastaturlayout, Ziffern und benannte Tasten als Scan-Code. */
  key: string;
}

/** Panel im Dock. Der Code liefert den Inhalt mit `ctx.panels.register(id, mount)`. */
export interface PanelDecl {
  /** Lokal im Plugin; im Layout heisst es `plugin:<pluginId>/<id>`. */
  id: string;
  title: string;
  /** Lucide-Name, z. B. "list-checks". */
  icon?: string;
  /**
   * Wo es beim ersten `reveal` landet, solange der User es im Layout-Editor nicht platziert hat. Standard "right".
   * Nach dem Schliessen oeffnet `reveal` es wieder in der zuletzt genutzten Gruppe.
   */
  area?: "left" | "right" | "bottom" | "editor";
}

/**
 * Sprache: Dateizuordnung fuer Aktivierung (onLanguage) und Highlighting. Den Parser liefert `ctx.cm.registerLanguage`.
 * Die ID ist der LSP- bzw. VS-Code-Identifier. Kern-Tabelle (Grammatik aus @codemirror/language-data bzw. eigenem Paket):
 * typescript, typescriptreact, javascript, javascriptreact, json, jsonc, html, css, scss, sass, less, markdown, xml, yaml,
 * toml, python, rust, go, c, cpp, csharp, java, php, sql, swift, kotlin, ruby, lua, shellscript, powershell, dockerfile,
 * diff, ini, vue, svelte (Grammatik HTML), plaintext. Uebrige Sprachen aus language-data: Name klein, ohne Leer- und Sonderzeichen.
 */
export interface LanguageDecl {
  /** Z. B. "nix". Eine Kern-ID hier ersetzt mit registerLanguage den Kern-Parser fuer die genannten Endungen (grammar nie). */
  id: Id;
  title: string;
  /** Mit Punkt, z. B. [".nix"]; Gross-/Kleinschreibung egal. */
  extensions?: string[];
  /** Ganze Dateinamen, z. B. ["Dockerfile"]. */
  filenames?: string[];
  /**
   * TextMate-Grammatik (JSON, auch mit Kommentaren, oder plist), ohne eigenen Code. Nur Rueckfall: fuer Dateien, die der Kern
   * selbst faerbt, gilt sie nicht. Zeilen ab 10 000 Zeichen werden teilweise, Dateien ueber 1 MB gar nicht gefaerbt.
   */
  grammar?: {
    /** Relativ zum Erweiterungsordner. */
    path: string;
    /** scopeName der Grammatik, z. B. "source.nix". */
    scopeName: string;
    /** Weitere Grammatiken, die per include vorkommen: scopeName -> Pfad. */
    embedded?: Record<string, string>;
  };
  /**
   * language-configuration.json wie in VS Code: comments, brackets, autoClosingPairs, surroundingPairs, indentationRules,
   * onEnterRules (ohne notIn) und folding.markers. Wie grammar nur Rueckfall. Regulaere Ausdruecke laufen in Oniguruma.
   */
  configuration?: string;
}

/** Ansicht fuer Dateitypen, die der Texteditor nicht zeigt (z. B. Bilder). Der Code liefert sie mit `ctx.editor.registerViewer`. */
export interface ViewerDecl {
  id: string;
  title: string;
  /** Mit Punkt, z. B. [".png", ".jpg"]; Gross-/Kleinschreibung egal. Die Ansicht ersetzt fuer diese Endungen den Texteditor (die Datei wird nicht gelesen). */
  extensions: string[];
}

/**
 * Werkzeug fuer Claude. Heisst bei Claude `<pluginId>__<name>` (Kern-Tools haben kein `__`, also keine Kollision).
 * Rust zeigt die Definition vor der ersten Nutzung und hasht name, description, inputSchema und readOnly; aendert sich der Hash,
 * fragt es neu. readOnly true: nach der einmaligen Bestaetigung laeuft es direkt. false: Rust fragt bei jedem Aufruf mit allen
 * Parametern ungekuerzt. Neue oder entfernte Tools sieht Claude erst in einer neuen Sitzung; ein Tool eines ausgeschalteten
 * Plugins antwortet mit einem klaren Fehler.
 */
export interface McpToolDecl {
  /** a-z, 0-9, _ ; hoechstens 16 Zeichen. */
  name: string;
  /** Hoechstens 1000 Zeichen; steht auch im Freigabedialog. */
  description: string;
  /** JSON-Schema (type "object") der Argumente; Claude sieht es, Rust prueft es nicht. */
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

export interface Contributes {
  settings?: SettingDecl[];
  /** Aus v1, rein deklarativ. */
  linkProviders?: LinkDecl[];
  commands?: CommandDecl[];
  keybindings?: KeybindingDecl[];
  panels?: PanelDecl[];
  languages?: LanguageDecl[];
  viewers?: ViewerDecl[];
  mcpTools?: McpToolDecl[];
  /** Hoechstens 8. */
  languageServers?: LanguageServerDecl[];
}

/**
 * Language-Server ohne eigenen Code: die mitgelieferte Erweiterung "lsp" startet ihn fuer Dateien dieser Sprachen. Die App
 * installiert ihn nie. Vor dem ersten Start je Projekt fragt Rust mit der vollen Befehlszeile (samt initializationOptions
 * und settings); aendert sich davon etwas, fragt es neu. Gesucht wird wie bei `ProcessApi.spawn`: `node_modules/.bin` des
 * Projekts geht PATH vor. Fuer eine Sprache, die "lsp" selbst bedient, gilt dessen Server.
 */
export interface LanguageServerDecl {
  /** a–z, 0–9 und -, hoechstens 32 Zeichen. */
  id: Id;
  /** Hoechstens 40 Zeichen. */
  title: string;
  /** Sprach-IDs (Doc.languageId), 1 bis 20; auch die anderer Erweiterungen (contributes.languages). */
  languages: string[];
  /** Nur der Name eines Programms, kein Pfad; hoechstens 64 Zeichen aus A–Z, a–z, 0–9, `. _ + -`. */
  command: string;
  /**
   * Hoechstens 16 zu je 200 Zeichen, mit command zusammen 1000; ohne Steuer-, unsichtbare Zeichen und `"`. Ist das Programm
   * eine .cmd/.bat, auch ohne `% ! ^ & | < >`.
   */
  args?: string[];
  /** Je hoechstens 2000 Zeichen als JSON. */
  initializationOptions?: Record<string, unknown>;
  /** Einmal nach initialize per workspace/didChangeConfiguration. */
  settings?: Record<string, unknown>;
  /** Hoechstens 300 Zeichen: wie man das Programm installiert, falls es fehlt. */
  hint?: string;
}

/**
 * Zusaetzliche Ausloeser. Die meisten ergeben sich aus contributes und muessen nicht hier stehen:
 * Befehl aufgerufen, Panel gezeigt, Datei mit Viewer-Endung geoeffnet, Dokument einer beigetragenen Sprache geoeffnet,
 * MCP-Tool aufgerufen. "onStartup" laeuft erst nach dem ersten Bild; "onLanguage:<id>" auch fuer Kern-Sprachen.
 */
export type ActivationEvent = "onStartup" | `onLanguage:${string}`;

/**
 * Manifest v2 (`manifest.json` im Plugin-Ordner). Ohne `main` ist das Plugin rein deklarativ. Jede Installation bestaetigt der User
 * in einem eigenen Fenster der App (Name, ID, Version, Quelle, Code ja/nein, Programme, Werkzeuge fuer Claude).
 */
export interface Manifest {
  $schema?: string;
  manifestVersion: 2;
  id: Id;
  /** Hoechstens 32 Zeichen. */
  name: string;
  /** Semver, z. B. "1.2.0". */
  version: string;
  description?: string;
  author?: string;
  homepage?: string;
  /** Semver-Bereich der API, z. B. { "atelier": "^2.0.0" }. Passt er nicht, laedt die App das Plugin nicht. */
  engines: { atelier: string };
  /** ES-Modul relativ zum Plugin-Ordner, fertig gebaut (kein npm install, kein Build beim Installieren). Exportiert `PluginModule`. */
  main?: string;
  activationEvents?: ActivationEvent[];
  permissions?: {
    /**
     * true: darf Programme starten (`ctx.process`). Der Install-Dialog warnt deutlich. Zusaetzlich fragt Rust pro Projekt einmal
     * nativ, ob das Plugin dort Programme starten darf (sie fuehren Projektcode aus).
     * Ohne beides rejected `spawn`. Jeder Start, jede Freigabe und Ablehnung steht im Protokoll des Plugins
     * (App-Daten, plugin-logs/<id>.log).
     */
    process?: boolean;
  };
  contributes?: Contributes;
}

/**
 * Manifest v1 (heute Jira). Bleibt gueltig: der Loader liest es als v2 ohne `main`, mit engines { atelier: "^2.0.0" };
 * settings und linkProviders gelten unveraendert, auch die v1-Laengen (id 64, name 60). Neue Felder nur mit manifestVersion 2.
 */
export interface ManifestV1 {
  $schema?: string;
  manifestVersion: 1;
  id: Id;
  name: string;
  version: string;
  description?: string;
  author?: string;
  homepage?: string;
  contributes?: { settings?: SettingDecl[]; linkProviders?: LinkDecl[] };
}

// ---------------------------------------------------------------------------------------------------------------------
// Lebenszyklus

/** Etwas Angemeldetes; `dispose()` entfernt es vorzeitig, sonst raeumt die App beim Ausschalten auf. Mehrfacher Aufruf ist harmlos. */
export interface Disposable {
  dispose(): void;
}

/** Abo auf ein Ereignis. Listener laufen synchron und sollen billig bleiben (teure Arbeit selbst entprellen). */
export type Listen<T> = (listener: (e: T) => void) => Disposable;

/**
 * Export des `main`-Moduls.
 * Lebenszyklus: Ausloeser tritt ein -> Modul laden -> activate(ctx). Ausschalten, Update und Neuladen (Dev-Modus) ohne
 * App-Neustart: deactivate() -> alle Disposables aus ctx -> Modul verwerfen.
 * Auf Modulebene nichts anmelden und keine Listener, Timer oder DOM anlegen: das bliebe nach dem Ausschalten zurueck.
 */
export interface PluginModule {
  /**
   * Alles anmelden, was die Beitraege im Manifest brauchen. Wirft oder rejected es, bleibt das Plugin aus und die App zeigt den Fehler.
   * Hoechstens 10 s, das Laden des Moduls zaehlt mit; schwere Arbeit (Downloads, Installationen) nicht in activate, sondern danach oder bei Bedarf.
   */
  activate(ctx: Context): void | Promise<void>;
  /**
   * Gibt eigene Ressourcen frei, die nicht ueber ctx laufen. Laeuft vor dem automatischen Aufraeumen. ctx ist der aus activate:
   * nach schnellem Aus und An kann das Ende der alten Aktivierung erst nach dem Beginn der neuen kommen.
   */
  deactivate?(ctx: Context): void | Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Fassade

/** Alles, was ein Plugin von der App bekommt. Plugins greifen nie direkt in Svelte-Stores, `invoke` oder App-Module. */
export interface Context {
  readonly plugin: PluginInfo;
  readonly editor: EditorApi;
  readonly commands: CommandsApi;
  readonly panels: PanelsApi;
  readonly settings: SettingsApi;
  readonly storage: StorageApi;
  readonly fs: FsApi;
  readonly process: ProcessApi;
  readonly ui: UiApi;
  readonly cm: CmApi;
  readonly mcp: McpApi;
  readonly preview: PreviewApi;
}

export interface PluginInfo {
  readonly id: Id;
  readonly version: string;
  /**
   * Absoluter Ordner nur fuer dieses Plugin in den App-Daten (z. B. installierte Language-Server). Erlaubt als `cwd`,
   * als Install-Prefix und fuer `command`. Bleibt bei Updates erhalten, faellt beim Deinstallieren weg.
   */
  readonly dataDir: string;
  /**
   * URL einer eigenen Datei des Plugins (`plugin://...`, relativ zum Plugin-Ordner), z. B. fuer fetch von Grammatiken
   * oder WebAssembly.instantiateStreaming. Enthaelt die Version, ist also nach Updates frisch.
   */
  url(rel: string): string;
}

/** Ziel-Projekt eines Aufrufs; ohne Angabe das Projekt des aktiven Editors. Fehlt beides, rejected der Aufruf. */
export interface InProject {
  /**
   * Absoluter Projektpfad, z. B. aus `Doc.project` oder `McpCall.project`. Nur Projekte mit offenem Editor: Rust prueft
   * gegen dieselbe Menge wie das preview-Schema (PreviewRoots) und rejected andere.
   */
  project?: string;
}

/** Haengt Inhalt in `el` ein und liefert die Aufraeum-Funktion. Kann oft laufen: das Dock haengt inaktive Tabs aus. */
export type Mount<I extends { project: string } = { project: string }> = (el: HTMLElement, info: I) => () => void;

// --- editor ----------------------------------------------------------------------------------------------------------

/** Ein im Editor geoeffnetes Dokument (Tab). Lebt bis onDidClose; danach werfen die Methoden. */
export interface Doc {
  /** Absoluter Projektpfad. */
  readonly project: string;
  /** Relativ zum Projekt, "/" getrennt. */
  readonly path: string;
  /** Sprach-ID (siehe LanguageDecl), "plaintext" ohne Grammatik. */
  readonly languageId: string;
  /** Zaehlt bei jeder Aenderung hoch. */
  readonly version: number;
  /** Ungespeicherte Aenderungen. */
  readonly dirty: boolean;
  /** Aktueller Stand mit LF, auch direkt nach einer Eingabe (die App schreibt vorher ausstehende Aenderungen durch). */
  text(): string;
}

/** Textaenderung; from/to (UTF-16) beziehen sich auf den Text vor allen Aenderungen derselben Liste. */
export interface TextChange {
  from: number;
  /** Standard from (reines Einfuegen). */
  to?: number;
  insert: string;
}

/** Befund fuer Problems-Panel, Unterstreichung und Claudes getDiagnostics. Quelle ist das Plugin. */
export interface Diagnostic {
  line: number;
  col: number;
  /** Ohne Ende reicht der Befund bis zum Zeilenende. */
  endLine?: number;
  endCol?: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  /** Unterquelle fuer die Anzeige, z. B. "tsserver". */
  source?: string;
  /** Regelcode, z. B. 2304; Claude sieht ihn. */
  code?: string | number;
  /** Eigener Befehl (contributes.commands) als Knopf am Befund; der Cursor steht dann auf dem Befund. */
  command?: string;
}

/** Treffer fuer Quick Open mit "@" (Datei) und "#" (Projekt). */
export interface SymbolItem {
  name: string;
  /** Z. B. "function", "class". */
  kind?: string;
  container?: string;
  path: string;
  line: number;
  col: number;
}

/** Datei, die ein Viewer zeigen soll. */
export interface ViewerFile {
  readonly project: string;
  readonly path: string;
  /** preview-URL der Datei (mit ?v=<mtime>); aendert sich die Datei auf der Platte, haengt die App den Viewer neu ein (Aufraeumfunktion, dann Mount mit neuer URL). */
  readonly url: string;
}

export interface EditorApi {
  /** Dokument des aktiven Editor-Tabs, sonst undefined (z. B. Viewer-Tab oder kein Editor offen). */
  active(): Doc | undefined;
  /** Alle offenen Dokumente aller Projekte. */
  documents(): readonly Doc[];
  /** Sprach-ID, die ein Dokument dieses Pfads haette (Doc.languageId), ohne es zu oeffnen. */
  languageId(path: string): string;
  /** Aktiver Tab hat gewechselt (undefined: kein Text-Dokument aktiv). */
  readonly onDidChangeActive: Listen<Doc | undefined>;
  /**
   * Auch beim Umbenennen: erst onDidClose mit altem Pfad, dann onDidOpen mit neuem. Vor der Aktivierung geoeffnete Dokumente
   * liefert nur `documents()`, dieses Ereignis kommt dafuer nicht nachtraeglich.
   */
  readonly onDidOpen: Listen<Doc>;
  readonly onDidClose: Listen<Doc>;
  /**
   * Jede Textaenderung, auch Neuladen von der Platte. `changes` ist ein ChangeSet von `ctx.cm.state` und Teil des stabilen
   * Vertrags (CodeMirror 6), nicht @experimental.
   */
  readonly onDidChange: Listen<{ doc: Doc; changes: cmState.ChangeSet }>;
  readonly onDidSave: Listen<Doc>;
  /**
   * Vor dem Speichern (z. B. Formatieren). Gelieferte Aenderungen wendet die App vor dem Schreiben an.
   * Die App wartet hoechstens 2 s, danach speichert sie ohne diese Aenderungen. Alle Listener laufen gleichzeitig und beziehen sich auf
   * denselben Text; ihre Aenderungen werden zusammen angewendet. Eine Liste mit ungueltigen Positionen entfaellt ganz,
   * ebenso alle, wenn der Text sich waehrend des Wartens aendert.
   */
  onWillSave(listener: (doc: Doc) => Promise<TextChange[] | void> | TextChange[] | void): Disposable;
  /** Datei oeffnen und optional Cursor setzen (Zeile/Spalte ab 1). */
  open(path: string, opts?: InProject & { line?: number; col?: number }): Promise<Doc | undefined>;
  /**
   * Text einer offenen Datei aendern, als ungespeicherte Aenderung mit Undo. false: Datei nicht offen oder Aenderung passt nicht.
   * applyWorkspaceEdit (z. B. Umbenennen ueber mehrere Dateien) baut ein Plugin so: offene Dateien per `edit` (bleiben
   * ungespeichert, Undo moeglich), nicht offene per `fs.read` + `fs.write` (sofort auf der Platte); `save` nur, wenn gewuenscht.
   */
  edit(path: string, changes: TextChange[], opts?: InProject): Promise<boolean>;
  /** Offene Datei speichern (mit onWillSave). false: nicht offen, Konflikt mit der Platte oder Schreibfehler. */
  save(path: string, opts?: InProject): Promise<boolean>;
  /** Befunde dieses Plugins fuer eine Datei ersetzen ([] loescht). Andere Plugins behalten ihre. */
  setDiagnostics(path: string, items: Diagnostic[], opts?: InProject): void;
  /**
   * Laeuft, sobald das Probleme-Panel eines Projekts sichtbar ist, einmal je Projekt und nach refresh(). Solange zeigt es
   * "Pruefe das ganze Projekt …", danach message, mit command (contributes.commands) als Knopf. Rejected: keine Meldung.
   */
  registerProjectCheck(check: (project: string) => Promise<{ message: string; command?: string } | void>): ExtensionHandle;
  /** Quelle fuer Quick Open "@" und "#". Mehrere Quellen werden zusammengefuehrt. */
  registerSymbols(provider: {
    document?(doc: Doc): Promise<SymbolItem[]>;
    workspace?(query: string, project: string): Promise<SymbolItem[]>;
  }): Disposable;
  /** Inhalt fuer einen Viewer aus contributes.viewers. */
  registerViewer(id: string, mount: Mount<ViewerFile>): Disposable;
}

// --- commands, panels ------------------------------------------------------------------------------------------------

export interface CommandsApi {
  /**
   * Handler fuer einen Befehl aus contributes.commands (lokale ID). Befehlspalette, Tastenkuerzel und Knoepfe an Befunden
   * rufen ihn auf; project ist das Projekt, in dem das geschah (ohne offenen Editor undefined).
   */
  register(id: string, handler: (call: { project?: string }) => unknown): Disposable;
}

export interface PanelsApi {
  /**
   * Inhalt eines Panels aus contributes.panels (lokale ID), als Mount-Funktion ohne Svelte-Build; `info.project` ist das
   * Projekt des Editors, in dem das Panel liegt. Styling ueber `ctx.ui.classes` und Design-Tokens.
   * Zustand nicht im DOM halten (Aushaengen), sondern im Modul oder in storage.
   */
  register(id: string, mount: Mount): Disposable;
  /** Panel zeigen und fokussieren; erster Aufruf: in seiner `area`, nach dem Schliessen: in der zuletzt genutzten Gruppe. */
  reveal(id: string, opts?: InProject): void;
}

// --- settings, storage -----------------------------------------------------------------------------------------------

export type SettingValue = string | boolean;

export interface SettingsApi {
  /** Wert einer deklarierten Einstellung: Projektwert > globaler Wert > default. */
  get<T extends SettingValue = SettingValue>(key: string, opts?: InProject): T;
  /** scope "repo" schreibt den Projektwert (nur bei scope repo im Manifest). undefined loescht ihn. */
  set(key: string, value: SettingValue | undefined, opts?: InProject & { scope?: "global" | "repo" }): Promise<void>;
  /** Wert hat sich geaendert (in der Einstellungsseite oder per set). project gesetzt: nur dieser Projektwert. */
  readonly onDidChange: Listen<{ key: string; project?: string }>;
}

/** Schluessel-Wert-Speicher fuer JSON-Werte, getrennt pro Plugin. Fuer Daten, die keine Einstellung sind. */
export interface KeyValue {
  get<T = unknown>(key: string): Promise<T | undefined>;
  /** undefined loescht. */
  set(key: string, value: unknown): Promise<void>;
}

export interface StorageApi {
  /** Pro Projekt, in den App-Daten gespeichert (landet nie in git). App-weite Daten: Dateien in `ctx.plugin.dataDir`. */
  project(opts?: InProject): KeyValue;
}

// --- fs, process -----------------------------------------------------------------------------------------------------

export interface FsApi {
  /** Text mit LF, ohne BOM. */
  read(path: string, opts?: InProject): Promise<string>;
  /** Schreibt Text; ist die Datei im Editor offen, aktualisiert die App den Tab. Ordner werden angelegt. */
  write(
    path: string,
    text: string,
    opts?: InProject & {
      /** Rejected, wenn die Datei auf der Platte nicht (mehr) diesen Text hat. */
      expect?: string;
    },
  ): Promise<void>;
  /** mtime (ms seit 1970) je Pfad in einem Aufruf; null: gibt es nicht oder Pfad nicht erlaubt. */
  mtimes(paths: string[], opts?: InProject): Promise<(number | null)[]>;
  /** Eintraege eines Ordners ("" = Projektordner). */
  list(dir: string, opts?: InProject): Promise<{ name: string; dir: boolean }[]>;
  /** Alle Dateien des Projekts ohne von git ignorierte, wie Quick Open sie kennt. */
  files(opts?: InProject): Promise<string[]>;
  /** null: existiert nicht. mtime in Millisekunden seit 1970. */
  stat(path: string, opts?: InProject): Promise<{ dir: boolean; size: number; mtime: number } | null>;
}

export interface SpawnOptions extends InProject {
  /** Programmname (Suche wie bei `which` ohne dirs) oder absoluter Pfad, z. B. aus `which` oder unter `ctx.plugin.dataDir`. */
  command: string;
  args?: string[];
  /** Relativ zum Projekt (Standard "") oder `ctx.plugin.dataDir` bzw. ein Ordner darin. */
  cwd?: string;
  /** Zusaetzlich zur Umgebung der App. */
  env?: Record<string, string>;
  /** Fragt auch nach frueherer Ablehnung neu. Nur nach einem Klick des Users setzen. */
  askAgain?: boolean;
}

/**
 * Laufender Prozess. dispose() beendet den ganzen Prozessbaum (Windows: Job Object, auch Enkel ohne Eltern); ebenso enden alle
 * Prozesse eines Plugins beim Ausschalten, beim Schliessen des Projekt-Editors, beim Neuladen und beim Ende der App. Endet der
 * Prozess selbst, beendet die App auch seine uebrigen Kinder.
 * Ausgaben puffert die App bis zum ersten Listener (je Strom hoechstens etwa 1 MiB, Aelteres faellt weg), frueh startende
 * Programme verlieren also nichts. stderr kommt in ganzen Zeilen, eine oder mehrere je Aufruf (ueberlange Zeilen in Stuecken
 * von 64 KiB). Bei einer Flut bremst die App das Programm ueber die Pipe, statt die Oberflaeche zu blockieren.
 */
export interface ProcessBase extends Disposable {
  readonly onStderr: Listen<string>;
  /** Exit-Code, null bei Abbruch per Signal oder dispose(). */
  readonly exited: Promise<number | null>;
}

/** stdout/stdin als UTF-8-Text in Stuecken (nicht zeilenweise). */
export interface TextProcess extends ProcessBase {
  readonly onStdout: Listen<string>;
  /** Reiht ein, in Reihenfolge (write und send). Liest das Programm nicht, wartet die App und schickt nichts doppelt und
   *  laesst nichts aus. Erst ab etwa 128 Mio. wartenden Zeichen beendet sie den Prozess (Grund ueber onStderr). Was beim
   *  Ende des Prozesses noch wartet, faellt weg. */
  write(text: string): void;
  /** Schliesst stdin (z. B. fuer Programme, die bis EOF lesen). */
  end(): void;
}

/**
 * stdio mit JSON-RPC und Content-Length-Rahmen (LSP); Rust rahmt. Nachrichten sind JSON-Strings, hoechstens
 * 64 MiB. Ein kaputter Rahmen (kein Content-Length, zu gross) beendet den Prozess, der Grund kommt ueber onStderr.
 */
export interface RpcProcess extends ProcessBase {
  readonly onMessage: Listen<string>;
  send(json: string): void;
}

export interface ProcessApi {
  /**
   * Startet ein Programm ohne Shell. Rejected ohne permissions.process, ohne Projektfreigabe (siehe Manifest) oder wenn
   * das Programm fehlt. Der Freigabedialog zeigt den aufgeloesten Pfad des Programms (`node_modules/.bin` geht PATH vor).
   */
  spawn(opts: SpawnOptions & { mode?: "text" }): Promise<TextProcess>;
  spawn(opts: SpawnOptions & { mode: "jsonrpc" }): Promise<RpcProcess>;
  /** Stand der Projektfreigabe, ohne zu fragen. "denied" bleibt, bis `askAgain` oder "Freigaben zuruecksetzen" es aufhebt. */
  access(opts?: InProject): Promise<"granted" | "denied" | "unasked">;
  /**
   * Absoluter Pfad eines Programms oder null. Reihenfolge: `node_modules/.bin` des Projekts (nur mit erteilter
   * Projektfreigabe; `local: false` laesst es aus), dann `dirs`, dann PATH.
   * `dirs`: absolut, "~/..." oder "${env:NAME}/...", z. B. "~/.cargo/bin", "${env:GOBIN}", "${env:ProgramFiles}/LLVM/bin".
   * Fehlt die Variable (oder ist ihr Wert kein absoluter Pfad), entfaellt der Eintrag. Andere Ersetzungen und ".." sind
   * Fehler. Werte der Umgebung erfaehrt das Plugin nur als Teil eines gefundenen Programmpfads.
   */
  which(name: string, opts?: InProject & { dirs?: string[]; local?: boolean }): Promise<string | null>;
  /** `contributes.languageServers` aller eingeschalteten installierten Erweiterungen (abgesichert: keine). */
  servers(): readonly ContributedServer[];
  /** servers() oder die Dateizuordnung beigetragener Sprachen hat sich geaendert. */
  readonly onDidChangeServers: Listen<void>;
  /** Wie `access`, fuer die eigene Freigabe eines solchen Servers. */
  serverAccess(plugin: Id, id: string, opts?: InProject): Promise<"granted" | "denied" | "unasked">;
  /**
   * Startet einen davon (stdio, JSON-RPC, cwd = Projekt). Befehl und Argumente liest die App aus dem Manifest jener
   * Erweiterung; ihr gehoeren Frage, Freigabe und Protokoll. Nur die mitgelieferte "lsp" darf das.
   */
  spawnServer(plugin: Id, id: string, opts?: InProject & { askAgain?: boolean }): Promise<RpcProcess>;
}

/** Ein Server samt Herkunft. `rev` aendert sich mit den Dateien der Erweiterung. */
export type ContributedServer = LanguageServerDecl & { plugin: Id; rev: string };

// --- ui --------------------------------------------------------------------------------------------------------------

/** Stabile CSS-Variablen (Theme-Vertrag), nutzbar als `var(--<name>)` in Plugin-CSS. Nur Doku, keine Laufzeitfunktion. */
export type DesignToken =
  | "background" | "foreground" | "card" | "card-foreground" | "popover" | "popover-foreground"
  | "primary" | "primary-foreground" | "secondary" | "secondary-foreground" | "muted" | "muted-foreground"
  | "accent" | "accent-foreground" | "destructive" | "destructive-foreground" | "border" | "input" | "ring"
  | "chrome" | "success" | "warning" | "info" | "radius" | "editor" | "code-text"
  | "syn-keyword" | "syn-string" | "syn-comment" | "syn-number" | "syn-type" | "syn-fn"
  | "syn-prop" | "syn-const" | "syn-regexp" | "syn-meta" | "syn-operator"
  | "bracket-1" | "bracket-2" | "bracket-3";

export type ButtonVariant = "default" | "outline" | "ghost" | "destructive";
export type ButtonSize = "default" | "sm" | "xs" | "icon-sm";

export interface PickItem {
  label: string;
  description?: string;
}

/**
 * Bausteine fuer Panels ohne Svelte: Klassen aus atelier-ui (Tailwind) und Standard-Dialoge.
 * Diese Dialoge laufen im App-Fenster: Komfort, keine Sicherheitsgrenze (Freigaben kommen immer aus Rust, siehe Kopf).
 */
export interface UiApi {
  readonly classes: {
    button(opts?: { variant?: ButtonVariant; size?: ButtonSize }): string;
    input: string;
    /** Kopfleiste eines Panels. */
    paneBar: string;
  };
  /** Kurzer Hinweis (Toast). */
  notify(message: string, kind?: "info" | "warning" | "error"): void;
  /** Sprache der Oberflaeche; gilt bis zum Neustart. */
  readonly locale: "de" | "en";
  /** items: Liste unter der Frage, z. B. die betroffenen Dateien. */
  confirm(message: string, opts?: { title?: string; ok?: string; danger?: boolean; items?: { name: string; detail: string }[] }): Promise<boolean>;
  /** undefined bei Abbruch. */
  prompt(title: string, opts?: { value?: string; placeholder?: string }): Promise<string | undefined>;
  /** Auswahlliste mit Unscharf-Suche wie Quick Open; undefined bei Abbruch. */
  pick<T extends PickItem>(items: T[] | Promise<T[]>, opts?: { placeholder?: string }): Promise<T | undefined>;
}

// --- cm --------------------------------------------------------------------------------------------------------------

export interface ExtensionHandle extends Disposable {
  /** Fabrik fuer alle offenen Dokumente neu auswerten (z. B. nach Einstellungsaenderung). */
  refresh(): void;
}

/**
 * CodeMirror vom Host. Plugins buendeln kein eigenes @codemirror/* oder @lezer/* (zwei Instanzen brechen),
 * sondern nehmen die Module von hier. Die CodeMirror-Hauptversion (6) ist Teil des API-Vertrags.
 * @experimental Rohe Extensions koennen bei CodeMirror-Updates brechen.
 */
export interface CmApi {
  readonly state: typeof cmState;
  readonly view: typeof cmView;
  readonly language: typeof cmLanguage;
  readonly commands: typeof cmCommands;
  readonly autocomplete: typeof cmAutocomplete;
  readonly lint: typeof cmLint;
  readonly search: typeof cmSearch;
  readonly highlight: typeof lezerHighlight;
  readonly lspClient: typeof cmLspClient;
  /**
   * Gegenueber HEAD geaenderte Zeilen, wie sie der Aenderungsbalken des Editors zeigt: Zeilenanfang und Art. Leer ohne git.
   * Eine neue Liste kommt mit einer Transaktion (Effekte), also in `update` eines ViewPlugins sichtbar.
   */
  gitChanges(state: cmState.EditorState): { from: number; kind: "add" | "mod" | "del" }[];
  /**
   * Extension fuer jeden Text-Editor; als Fabrik pro Dokument (null: keine). Liegt in einem eigenen Compartment
   * des Plugins und wird beim Ausschalten entfernt, auch aus gespeicherten Editor-Zustaenden.
   */
  registerExtension(ext: cmState.Extension | ((doc: Doc) => cmState.Extension | null)): ExtensionHandle;
  /** Parser und Sprachdaten fuer eine Sprache aus contributes.languages; erst beim ersten passenden Dokument geladen. */
  registerLanguage(id: string, load: () => cmLanguage.LanguageSupport | Promise<cmLanguage.LanguageSupport>): Disposable;
  /**
   * Farben und Sprache des Editors fuer eine eigene EditorView, nach dem Dateinamen: Kern-Grammatik oder deklarative
   * (contributes.languages), nicht die per registerLanguage.
   */
  highlighting(path: string): Promise<cmState.Extension>;
  /**
   * Faltbereiche (Zeilen ab 1) als Ergaenzung zur Grammatik; null: keine Antwort, die alten bleiben. Wird beim Oeffnen und nach
   * Eingaben gefragt, refresh() fragt neu.
   */
  registerFolding(provide: (doc: Doc) => Promise<{ startLine: number; endLine: number }[] | null>): ExtensionHandle;
}

// --- mcp, preview ----------------------------------------------------------------------------------------------------

export interface McpCall {
  /** Projekt der Claude-Sitzung, die das Tool aufruft (Sitzung ohne Projekt: Home-Ordner; Aufrufe mit project scheitern dann). */
  readonly project: string;
}

export interface McpApi {
  /**
   * Handler fuer ein Tool aus contributes.mcpTools. Rust prueft die Freigabe (siehe McpToolDecl) und nur, dass args ein Objekt
   * ist (hoechstens 256 KiB); das Schema prueft das Plugin selbst. Rueckgabe ist der Text fuer Claude (hoechstens 1 Mio. Zeichen,
   * ab 80 KB in der Mitte gekuerzt); ein Fehler (throw/reject) kommt als isError an. Nach 60 s ohne Antwort
   * bekommt Claude einen Fehler; der Handler selbst laeuft weiter, sein Ergebnis verfaellt.
   */
  registerTool(name: string, handler: (args: Record<string, unknown>, call: McpCall) => string | Promise<string>): Disposable;
}

export interface PreviewApi {
  /**
   * URL einer Projektdatei fuer <img src> und <iframe src> (Schema preview://). Liefert nur Dateien von Projekten mit offenem
   * Editor. Seiten daraus laufen immer in einer Sandbox mit opakem Origin (Antwort-Header `Content-Security-Policy: sandbox
   * allow-scripts`, auch mit allow-same-origin am iframe) und laden nichts von fremden Servern.
   * Bewusster Kompromiss: Mit opakem Origin gehen Modul-Skripte (`<script type="module">`, also typische Vite-Builds),
   * Webfonts per @font-face aus Projektdateien und fetch/XHR auf eigene Projektdateien nicht; klassische Skripte, CSS,
   * Bilder, relative Verweise und @font-face mit data:-URL schon. Wer das braucht, baut die Seite als ein Bundle ohne Module
   * und mit eingebetteten Fonts (oder liefert Daten per postMessage).
   * `version` haengt ?v=... an, um den Cache nach Aenderungen zu umgehen.
   */
  url(path: string, opts?: InProject & { version?: number | string }): string;
}
