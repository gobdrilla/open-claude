// Controls come only from $lib/atelier-ui: raw elements and old import paths outside the library are errors.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// fileURLToPath, not .pathname: on Windows that is "/C:/…" and join() makes "C:\C:\…".
const root = fileURLToPath(new URL("..", import.meta.url));
const src = join(root, "src");
const lib = join(src, "lib", "atelier-ui");
const RAW = /<(button|input|select|textarea)\b/g;
const OLD = /\$lib\/components\/(ui|kit)\b|\$lib\/atelier-ui\/.+["']/g;

function* files(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (p !== lib) yield* files(p);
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

if (bad.length) {
  console.error(`atelier-ui: ${bad.length} place(s) bypass the UI library (use a component from $lib/atelier-ui or add one there):`);
  for (const b of bad) console.error("  " + b);
  process.exit(1);
}
console.log("atelier-ui: ok");
