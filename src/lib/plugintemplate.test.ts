import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

test("Vorlage: main.js passt zur d.ts", () => {
  const tsc = fileURLToPath(new URL("node_modules/typescript/bin/tsc", root));
  try {
    execFileSync(process.execPath, [tsc, "-p", fileURLToPath(new URL("jsconfig.json", template))], { encoding: "utf8" });
  } catch (e) {
    assert.fail((e as { stdout: string }).stdout);
  }
});
