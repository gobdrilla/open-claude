// Controls come only from $lib/atelier-ui: raw elements and old import paths outside the library are errors.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOKS } from "../src/lib/hooks.ts";

// fileURLToPath, not .pathname: on Windows that is "/C:/…" and join() makes "C:\C:\…".
const root = fileURLToPath(new URL("..", import.meta.url));
const src = join(root, "src");
const lib = join(src, "lib", "atelier-ui");
const RAW = /<(button|input|select|textarea)\b/g;
const OLD = /\$lib\/components\/(ui|kit)\b|\$lib\/atelier-ui\/.+["']/g;

function* files(dir, all = false) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (all || p !== lib) yield* files(p, all);
    } else if (/\.(svelte|ts|js)$/.test(e.name)) yield p;
  }
}

const bad = [];
for (const f of files(src)) {
  const lines = readFileSync(f, "utf8").split("\n");
  lines.forEach((l, i) => {
    const hits = [...l.matchAll(RAW)].map((m) => `<${m[1]}>`).concat([...l.matchAll(OLD)].map(() => "import not via $lib/atelier-ui"));
    for (const h of hits) bad.push(`${relative(root, f)}:${i + 1}  ${h}`);
  });
}

// Mitgelieferte Plugins (src/extensions/<id>/) kennen nur die Plugin-API (src/lib/plugins/atelier-editor.d.ts), nie App-Module:
// sonst liefen sie nicht als fertiges Modul aus einem fremden Ordner. Typ-Importe der API und relative Importe im Plugin sind erlaubt.
const bundled = join(src, "extensions");
const HOST = /^(@codemirror|@lezer|@tauri-apps)\/|^(codemirror|svelte)(\/|$)/;
for (const f of files(bundled)) {
  if (f.endsWith(".test.ts")) continue;
  const own = join(bundled, relative(bundled, f).split(sep)[0]);
  // Ueber den ganzen Text: mehrzeilige Importe. `import type` faellt beim Bauen weg.
  for (const m of readFileSync(f, "utf8").matchAll(/\b(?:(?:import|export)\s+(?!type\b)(?:[^"';]*?\bfrom\s*)?|import\s*\(\s*)["']([^"']+)["']/g))
    if (HOST.test(m[1])) bad.push(`${relative(root, f)}  mitgeliefertes Plugin buendelt ${m[1]} (zweite Instanz bzw. an der API vorbei): aus ctx nehmen, nur import type`);
    else if (/^\$(lib|app)\b/.test(m[1]) || (m[1].startsWith(".") && !join(dirname(f), m[1]).startsWith(own + sep))) bad.push(`${relative(root, f)}  mitgeliefertes Plugin importiert App-Code (${m[1]})`);
}

// Fragen, bei denen ein Klick loescht oder freigibt, zeigen sich ohne Theme-CSS: rote Knoepfe und alertdialog brauchen HoldTheme.
// Rote Knoepfe, die selbst nichts tun, sondern erst eine dieser Fragen oeffnen.
const ASKS_LATER = ["components/git/DiffView.svelte", "components/git/ReleasesPanel.svelte"];
const DANGER = /role="alertdialog"|<Button\b[^>]*variant=(?:"destructive"|\{[^}]*(?:tone|destructive))/;
for (const f of files(src, true)) {
  if (!f.endsWith(".svelte") || f.includes("primitives") || ASKS_LATER.some((x) => f.endsWith(x.split("/").join(sep)))) continue;
  const text = readFileSync(f, "utf8");
  if (DANGER.test(text) && !text.includes("<HoldTheme")) bad.push(`${relative(root, f)}  Frage mit rotem Knopf ohne <HoldTheme />`);
}

// data-ui: stabile Bereichsnamen fuer Theme-CSS und Tests. Jeder Name muss als festes Literal in src stehen, und umgekehrt.
const UI_NAMES = HOOKS.map((h) => h.name);
const uiSeen = new Map();
for (const f of files(src, true)) {
  readFileSync(f, "utf8").split("\n").forEach((l, i) => {
    for (const m of l.matchAll(/(?:^|\s)data-ui="([^"]*)"/g)) uiSeen.set(m[1], `${relative(root, f)}:${i + 1}`);
    if (/(?:^|\s)data-ui=\{/.test(l)) bad.push(`${relative(root, f)}:${i + 1}  data-ui nur als festes Literal, nicht berechnet`);
  });
}
for (const n of UI_NAMES) if (!uiSeen.has(n)) bad.push(`data-ui="${n}" fehlt in src`);
for (const [n, where] of uiSeen) if (!UI_NAMES.includes(n)) bad.push(`${where}  data-ui="${n}" fehlt in src/lib/hooks.ts`);

if (bad.length) {
  console.error(`atelier-ui: ${bad.length} place(s) bypass the UI library (use a component from $lib/atelier-ui or add one there):`);
  for (const b of bad) console.error("  " + b);
  process.exit(1);
}
console.log("atelier-ui: ok");
