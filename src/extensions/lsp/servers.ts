// Die Language-Server: feste Tabelle, Zuordnung nach Endung, Suchen, Installieren, Starten. Installiert wird nur, was hier steht,
// und erst nach der Projektfreigabe: der erste spawn im Projekt (Server oder Installation) stellt die Frage.
import type { Context, ContributedServer, RpcProcess } from "../../lib/plugins/atelier-editor";
import { t } from "./i18n.ts";

type Server = {
  command: string;
  args?: string[];
  /** npm-Pakete; solche Server gelten auch aus node_modules/.bin des Projekts. */
  npm?: string[];
  /** Befehl, der den Server ausserhalb von npm installiert. */
  install?: string[];
  /** Nur von Hand zu installieren: Hinweistext. */
  manual?: string;
  /** Nur ein Angebot: ein Server einer Erweiterung fuer dieselbe Sprache geht vor. */
  fallback?: boolean;
};

/** Ohne es liest tsserver jeden .svelte-Import in .ts-Dateien als reinen Default-Export und meldet falsche Fehler. */
const SVELTE_PLUGIN = "typescript-svelte-plugin";

const byOs = (mac: string, windows: string, linux: string) => (navigator.userAgent.includes("Mac") ? mac : navigator.userAgent.includes("Windows") ? windows : linux);

/**
 * npm-Server teilen sich ein Prefix (dataDir): svelte-language-server will typescript als Peer in ^5.9/^6, ein freies "typescript"
 * zieht 7 und laesst die Svelte-Installation an ERESOLVE scheitern. Darum beide auf 6.
 * shortcut: typescript@6 fest, anheben, sobald svelte-language-server typescript 7 als Peer erlaubt.
 */
export const SERVERS: Record<string, Server> = {
  typescript: { command: "typescript-language-server", args: ["--stdio"], npm: ["typescript-language-server", "typescript@6", SVELTE_PLUGIN] },
  svelte: { command: "svelteserver", args: ["--stdio"], npm: ["svelte-language-server", "typescript@6"] },
  rust: { command: "rust-analyzer", install: ["rustup", "component", "add", "rust-analyzer"] },
  python: { command: "pyright-langserver", args: ["--stdio"], npm: ["pyright"] },
  go: { command: "gopls", install: ["go", "install", "golang.org/x/tools/gopls@latest"] },
  // Ohne --background-index: sonst legt clangd .cache/ ins Projekt.
  clangd: {
    command: "clangd",
    manual: byOs("Xcode Command Line Tools, LLVM oder Paketmanager (clangd)", "winget install LLVM.LLVM", "Paket clangd (Debian/Ubuntu), clang-tools-extra (Fedora) oder clang (Arch)"),
  },
  csharp: { command: "csharp-ls", install: ["dotnet", "tool", "install", "-g", "csharp-ls"] },
  swift: { command: "sourcekit-lsp", manual: byOs("Xcode bzw. Swift-Toolchain", "winget install Swift.Toolchain", "Swift-Toolchain von swift.org/install") },
  json: { command: "vscode-json-language-server", args: ["--stdio"], npm: ["vscode-langservers-extracted"] },
  css: { command: "vscode-css-language-server", args: ["--stdio"], npm: ["vscode-langservers-extracted"] },
  html: { command: "vscode-html-language-server", args: ["--stdio"], npm: ["vscode-langservers-extracted"] },
  yaml: { command: "yaml-language-server", args: ["--stdio"], npm: ["yaml-language-server"] },
  nix: { command: "nixd", manual: "nixd (nix profile install nixpkgs#nixd)", fallback: true },
};

/** Endung -> [Schluessel in SERVERS, LSP-languageId]. Nicht Doc.languageId: .json5 waere dort jsonc und bekaeme falsche Fehler. */
const BY_EXT: Record<string, [string, string]> = {
  ts: ["typescript", "typescript"],
  mts: ["typescript", "typescript"],
  cts: ["typescript", "typescript"],
  tsx: ["typescript", "typescriptreact"],
  js: ["typescript", "javascript"],
  mjs: ["typescript", "javascript"],
  cjs: ["typescript", "javascript"],
  jsx: ["typescript", "javascriptreact"],
  svelte: ["svelte", "svelte"],
  rs: ["rust", "rust"],
  py: ["python", "python"],
  pyi: ["python", "python"],
  go: ["go", "go"],
  c: ["clangd", "c"],
  h: ["clangd", "c"],
  cc: ["clangd", "cpp"],
  cpp: ["clangd", "cpp"],
  cxx: ["clangd", "cpp"],
  hpp: ["clangd", "cpp"],
  hxx: ["clangd", "cpp"],
  cs: ["csharp", "csharp"],
  swift: ["swift", "swift"],
  json: ["json", "json"],
  jsonc: ["json", "jsonc"],
  css: ["css", "css"],
  scss: ["css", "scss"],
  less: ["css", "less"],
  html: ["html", "html"],
  htm: ["html", "html"],
  yaml: ["yaml", "yaml"],
  yml: ["yaml", "yaml"],
  nix: ["nix", "nix"],
};

/** Server anderer Erweiterungen (contributes.languageServers), Schluessel "<erweiterung>/<id>/<rev>": ein Update startet neu. */
let foreign = new Map<string, ContributedServer>();
let languageOf: (path: string) => string = () => "";

export function setForeign(list: readonly ContributedServer[], languageId: (path: string) => string) {
  foreign = new Map(list.map((s) => [`${s.plugin}/${s.id}/${s.rev}`, s]));
  languageOf = languageId;
}
export const foreignOf = (server: string): ContributedServer | undefined => foreign.get(server);
export const isForeign = (server: string) => server.includes("/");
export const commandOf = (server: string): string => (isForeign(server) ? (foreign.get(server)?.command ?? server) : SERVERS[server].command);

/** Die eigene Tabelle geht vor, nur ihre Angebote (fallback) weichen einer Erweiterung. */
export function serverFor(path: string): { server: string; languageId: string } | null {
  const dot = path.lastIndexOf(".");
  const hit = dot > path.lastIndexOf("/") ? BY_EXT[path.slice(dot + 1).toLowerCase()] : undefined;
  if (hit && !SERVERS[hit[0]].fallback) return { server: hit[0], languageId: hit[1] };
  if (foreign.size) {
    const languageId = languageOf(path);
    for (const [server, s] of foreign) if (s.languages.includes(languageId)) return { server, languageId };
  }
  return hit ? { server: hit[0], languageId: hit[1] } : null;
}

/** Stand der Freigabe: die eigenen Server teilen sich eine, jeder einer Erweiterung hat seine. */
export function accessOf(c: Context, project: string, server: string) {
  const s = foreign.get(server);
  return s ? c.process.serverAccess(s.plugin, s.id, { project }) : c.process.access({ project });
}

/** initializationOptions, wo Inlay-Hinweise und Code Vision nicht von selbst an sind (rust-analyzer und clangd: Hinweise schon). */
const INIT_OPTIONS: Record<string, object> = {
  // Usage and implementation counts; Run/Debug lenses would need commands this client does not run.
  rust: {
    lens: {
      enable: true,
      run: { enable: false },
      debug: { enable: false },
      implementations: { enable: true },
      references: { adt: { enable: true }, method: { enable: true }, trait: { enable: true } },
    },
  },
  typescript: {
    preferences: {
      includeInlayParameterNameHints: "literals",
      includeInlayParameterNameHintsWhenArgumentMatchesName: false,
      includeInlayVariableTypeHints: true,
      includeInlayVariableTypeHintsWhenTypeMatchesName: false,
      includeInlayFunctionLikeReturnTypeHints: false,
    },
  },
};

/** tsserver laedt das Svelte-Plugin aus dataDir und laesst es weg, wenn es dort fehlt. */
export const initOptions = (server: string, dataDir: string): unknown =>
  server === "typescript" ? { ...INIT_OPTIONS.typescript, plugins: [{ name: SVELTE_PLUGIN, location: dataDir }] } : (foreign.get(server)?.initializationOptions ?? INIT_OPTIONS[server]);

const TS_LENS = {
  referencesCodeLens: { enabled: true, showOnAllFunctions: true },
  implementationsCodeLens: { enabled: true, showOnInterfaceMethods: true },
};

/** Einstellungen, die manche Server nur per workspace/didChangeConfiguration annehmen, einmal nach initialize. */
export const SETTINGS: Record<string, unknown> = {
  typescript: { typescript: TS_LENS, javascript: TS_LENS },
  svelte: { typescript: TS_LENS, javascript: TS_LENS },
};

export const settingsOf = (server: string): unknown => foreign.get(server)?.settings ?? SETTINGS[server];
/** Installationshinweis eines Servers; "" wenn seine Erweiterung keinen nennt. */
export const hintOf = (server: string): string => (isForeign(server) ? (foreign.get(server)?.hint ?? "") : hint(SERVERS[server]));

/** Installationshinweis fuer Meldungen. */
export const hint = (s: Server): string => (s.npm ? `npm i -g ${s.npm.join(" ")}` : (s.install?.join(" ") ?? t(s.manual!)));

/** Grund aus der Fehlerausgabe: npm endet mit leeren "npm error"-Zeilen und dem Log-Pfad, darum die ersten Zeilen mit Inhalt. */
export const installReason = (err: string): string =>
  err
    .split("\n")
    .map((l) => l.replace(/^(npm (error|ERR!))+/, "").trim())
    .filter((l) => l && !l.startsWith("A complete log of this run"))
    .slice(0, 4)
    .join("\n");

/** Weder der Server noch das Programm zum Installieren ist da: es gab nichts zu starten, also auch keine Freigabefrage. */
export class Missing extends Error {}

type Opts = {
  /** Nach einem Klick des Users: fragt auch nach frueherer Ablehnung. */
  ask: boolean;
  /** Vorhandenes gilt als kaputt: erst neu installieren. */
  repair: boolean;
  /** false: niemand wartet mehr auf den Server (Projekt zu, Erweiterung aus). */
  live: () => boolean;
  oninstall: (on: boolean) => void;
};

/** Ordner, in die install (oben) legt, samt LLVM-Installer: der traegt clangd unter Windows nur optional in den PATH ein. */
const DIRS = ["${env:CARGO_HOME}/bin", "~/.cargo/bin", "${env:GOBIN}", "${env:GOPATH}/bin", "~/go/bin", "~/.dotnet/tools", "${env:ProgramFiles}/LLVM/bin"];

/** Projekt (nur npm-Server), PATH, dann die Ordner der Installationen. own: aus dataDir, also von uns installiert. */
async function find(c: Context, project: string, s: Server): Promise<{ command: string; own: boolean } | null> {
  if (s.npm) {
    // Vor der Freigabe verschweigt which das Projekt, die Frage soll aber zeigen, was wirklich startet: spawn sucht den Namen dort zuerst.
    const names = navigator.userAgent.includes("Windows") ? [`${s.command}.exe`, `${s.command}.cmd`] : [s.command];
    const bin = await c.fs.list("node_modules/.bin", { project }).catch(() => []);
    if (bin.some((f) => names.includes(f.name))) return { command: s.command, own: false };
  }
  const path = await c.process.which(s.command, { project, local: false });
  if (path) return { command: path, own: false };
  const dirs = s.npm ? [`${c.plugin.dataDir}/node_modules/.bin`] : DIRS;
  const own = await c.process.which(s.command, { project, local: false, dirs });
  return own ? { command: own, own: !!s.npm } : null;
}

/** Ob sich eine Freigabe lohnt: was nie installiert wird (Erweiterungen, nur von Hand), muss da sein. */
export async function runnable(c: Context, project: string, server: string): Promise<boolean> {
  const s = foreign.get(server);
  if (!s) return !SERVERS[server].manual || !!(await find(c, project, SERVERS[server]));
  // Genau wie spawn in Rust (find in plugin_proc.rs): node_modules/.bin des Projekts, dann PATH.
  const windows = navigator.userAgent.includes("Windows");
  const names = windows && !/\.(exe|cmd|bat)$/i.test(s.command) ? [".exe", ".cmd", ".bat"].map((e) => s.command + e) : [s.command];
  const same = (a: string) => names.some((n) => (windows ? n.toLowerCase() === a.toLowerCase() : n === a));
  const bin = await c.fs.list("node_modules/.bin", { project }).catch(() => []);
  return bin.some((f) => !f.dir && same(f.name)) || !!(await c.process.which(s.command, { project, local: false }));
}

/** Hoechstens so lange darf eine Installation dauern: haengendes Netz hielte sonst alle weiteren auf. */
const INSTALL_MS = 300_000;
/** Eine Installation zur Zeit (gemeinsames npm-Prefix). Ueberlebt clear(): eine abgebrochene ist erst mit ihrem Prozess zu Ende. */
let queue: Promise<unknown> = Promise.resolve();

/** line in dataDir ausfuehren, nie im Projekt: dessen .npmrc (fremde Registry) und node_modules/.bin zaehlen hier nicht. */
function install(c: Context, project: string, name: string, line: string[], o: Opts, needed: () => Promise<boolean>): Promise<void> {
  const job = queue.then(async () => {
    if (!o.live()) throw new Error("cancelled");
    // Inzwischen von der Installation davor miterledigt (json, css und html sind ein Paket).
    if (!(await needed())) return;
    const cwd = c.plugin.dataDir;
    if (!cwd) throw new Error(t("Kein Datenordner für die Erweiterung"));
    const hint = line.join(" ");
    const command = await c.process.which(line[0], { project, local: false });
    if (!command) throw new Missing(t("{command} nicht gefunden. Installieren: {hint}", { command: name, hint }));
    // Eine Wiederholung statt zwei: ohne Netz dauerte es sonst je Paket 70 s bis zur Meldung.
    const args = line[0] === "npm" ? ["install", "--no-audit", "--no-fund", "--fetch-retries=1", "--prefix", cwd, ...line.slice(3)] : line.slice(1);
    const p = await c.process.spawn({ command, args, cwd, project, askAgain: o.ask });
    o.oninstall(true);
    let err = "";
    p.onStderr((s) => void (err.length < 1e5 && (err += s)));
    p.end();
    let late = false;
    const timer = setTimeout(() => ((late = true), p.dispose()), INSTALL_MS);
    const code = await p.exited;
    clearTimeout(timer);
    const reason = late ? t("Zeitüberschreitung nach 5 Minuten") : installReason(err) || t("keine Fehlerausgabe");
    if (code !== 0) throw new Error(t("Installation von {name} fehlgeschlagen ({hint}):\n{reason}", { name, hint, reason }));
    o.oninstall(false);
  });
  queue = job.catch(() => {});
  return job;
}

/** svelte.config neben dem Projekt oder svelte in package.json. */
async function svelteProject(c: Context, project: string): Promise<boolean> {
  const configs = await c.fs.mtimes(["svelte.config.js", "svelte.config.ts", "svelte.config.mjs"], { project });
  return configs.some((m) => m !== null) || (await c.fs.read("package.json", { project }).catch(() => "")).includes('"svelte"');
}

/** Das Svelte-Plugin wurde schon installiert oder versucht, nur einmal je Lauf: offline hielte npm sonst jeden Start auf. */
let pluginDone = false;
export const resetServers = () => void (pluginDone = false);

/** Server suchen, bei Bedarf installieren und starten. repairable: ein neuer Versuch mit repair kann helfen. */
export async function launch(c: Context, project: string, key: string, o: Opts): Promise<{ proc: RpcProcess; repairable: boolean }> {
  if (isForeign(key)) {
    // Nie installieren: nur starten, fehlt das Programm, den Hinweis der Erweiterung dazu.
    const f = foreign.get(key);
    if (!f) throw new Error("cancelled");
    const proc = await c.process.spawnServer(f.plugin, f.id, { project, askAgain: o.ask }).catch(async (e) => {
      throw new Error(f.hint && !(await runnable(c, project, key)) ? `${String(e?.message ?? e)}\n${t("Installieren: {hint}", { hint: f.hint })}` : String(e?.message ?? e));
    });
    return { proc, repairable: false };
  }
  const s = SERVERS[key];
  let found = o.repair ? null : await find(c, project, s);
  if (!found) {
    if (s.manual) throw new Missing(t("{command} nicht gefunden. Installieren: {hint}", { command: s.command, hint: hint(s) }));
    await install(c, project, s.command, s.install ?? ["npm", "i", "-g", ...s.npm!], o, async () => o.repair || !(await find(c, project, s)));
    if (key === "typescript") pluginDone = true;
    found = await find(c, project, s);
    if (!found) throw new Error(t("{command} nach der Installation nicht gefunden. Von Hand: {hint}", { command: s.command, hint: hint(s) }));
  }
  // Der Server kann aus dem Projekt oder PATH kommen, das Plugin liegt immer in dataDir. Scheitert das, laeuft er ohne.
  if (key === "typescript" && !pluginDone && (await svelteProject(c, project))) {
    await install(c, project, SVELTE_PLUGIN, ["npm", "i", "-g", "--prefer-offline", SVELTE_PLUGIN], o, async () => !pluginDone).catch(async (e) => {
      if (!o.live()) throw e;
      // Nur mit Freigabe weiter: der spawn unten fragte sonst nach einem Nein gleich noch einmal.
      if (!(e instanceof Missing) && (await c.process.access({ project })) !== "granted") throw e;
    });
    pluginDone = true;
  }
  const rustup = key === "rust" && !!(await c.process.which("rustup", { project, local: false }));
  if (!o.live()) throw new Error("cancelled");
  const proc = await c.process.spawn({ command: found.command, args: s.args, project, mode: "jsonrpc", askAgain: o.ask });
  // rustup legt rust-analyzer als Proxy an, auch wenn die Komponente fehlt: dann startet er nicht. Ohne rustup hilft kein neuer Versuch.
  return { proc, repairable: found.own || rustup };
}
