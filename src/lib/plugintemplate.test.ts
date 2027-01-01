import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePluginManifest } from "./plugins/manifest.ts";

const root = new URL("../../", import.meta.url);
const template = new URL("docs/plugins/template/", root);
const read = (url: URL) => readFileSync(url, "utf8").replace(/\r\n/g, "\n");

test("Vorlage: d.ts und Schema sind die Originale", () => {
  assert.equal(read(new URL("atelier-editor.d.ts", template)), read(new URL("src/lib/plugins/atelier-editor.d.ts", root)));
  assert.equal(read(new URL("manifest.schema.json", template)), read(new URL("src/extensions/manifest.schema.json", root)));
});

test("Vorlage: Manifest ohne Befund", () => {
  const r = parsePluginManifest(read(new URL("manifest.json", template)));
  assert.ok(!("error" in r), JSON.stringify(r));
  assert.deepEqual(r.warnings, []);
});

function typecheck(dir: string) {
  const tsc = fileURLToPath(new URL("node_modules/typescript/bin/tsc", root));
  try {
    execFileSync(process.execPath, [tsc, "-p", join(dir, "jsconfig.json")], { encoding: "utf8" });
  } catch (e) {
    assert.fail((e as { stdout: string }).stdout);
  }
}

test("Vorlage: main.js passt zur d.ts", () => typecheck(fileURLToPath(template)));

const example = new URL("docs/plugins/examples/markdown-preview/", root);

test("Beispiel Markdown-Vorschau: Manifest ohne Befund, main.js passt zur d.ts", () => {
  const r = parsePluginManifest(read(new URL("manifest.json", example)));
  assert.ok(!("error" in r), JSON.stringify(r));
  assert.deepEqual(r.warnings, []);
  // Das Beispiel hat keine eigene d.ts: wie ein Leser die aus der Vorlage danebenlegen.
  const dir = mkdtempSync(join(tmpdir(), "atelier-example-"));
  try {
    cpSync(fileURLToPath(example), dir, { recursive: true });
    for (const f of ["atelier-editor.d.ts", "jsconfig.json"]) cpSync(fileURLToPath(new URL(f, template)), join(dir, f));
    typecheck(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Beispiel Markdown-Vorschau: Links", async () => {
  const { resolveLink } = await import(new URL("main.js", example).href);
  for (const [from, href, path] of [
    ["docs/a.md", "b.md#x", "docs/b.md"],
    ["docs/a.md", "../img/My%20File.md?v=1", "img/My File.md"],
    ["docs/a.md", "/README.md", "README.md"],
    ["docs/a.md", "sub/", "docs/sub"],
    ["docs/a.md", ".", "docs"],
    ["a.md", "..", null],
    ["docs/a.md", "..%2F..%2Fx", null],
    ["docs/a.md", "..\\..\\x", null],
    ["a.md", "100%.md", "100%.md"],
  ])
    assert.equal(resolveLink(from, href), path, `${from} ${href}`);
});

test("Beispiel Markdown-Vorschau: Tutorial und Ordner sind gleich", () => {
  const page = read(new URL("docs/plugins/tutorial-markdown.md", root));
  const blocks = (lang: string) => [...page.matchAll(new RegExp(`^\`\`\`${lang}\n([\\s\\S]*?\n)\`\`\``, "gm"))].map((m) => m[1]);
  assert.equal(blocks("json")[0], read(new URL("manifest.json", example)));
  assert.equal(blocks("js").at(-1), read(new URL("main.js", example)));
});
