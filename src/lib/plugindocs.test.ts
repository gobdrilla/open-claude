import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { parsePluginManifest } from "./plugins/manifest.ts";

const root = new URL("../../", import.meta.url);
const read = (url: URL) => readFileSync(url, "utf8").replace(/\r\n/g, "\n");
const dir = new URL("docs/plugins/", root);
const pages = [new URL("README.md", root), ...readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => new URL(f, dir))];
const blocks = (lang: string) => pages.flatMap((p) => [...read(p).matchAll(new RegExp(`^\`\`\`${lang}\n([\\s\\S]*?)^\`\`\``, "gm"))].map((m) => ({ page: p.pathname, code: m[1] })));
/** Anker wie GitHub: klein, ohne Satzzeichen, Leerzeichen zu "-". */
const anchors = (md: string) => [...md.matchAll(/^#+ (.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replaceAll(" ", "-"));

test("Doku: js-Bloecke parsen", () => {
  for (const { page, code } of blocks("js")) {
    const { diagnostics } = ts.transpileModule(code, { reportDiagnostics: true, fileName: "a.js", compilerOptions: { allowJs: true, target: ts.ScriptTarget.ESNext } });
    assert.deepEqual(diagnostics?.map((d) => d.messageText), [], `${page}\n${code}`);
  }
});

test("Doku: json ist gueltig, Manifeste ohne Befund", () => {
  for (const { page, code } of blocks("json")) {
    if (!("manifestVersion" in JSON.parse(code))) continue;
    const r = parsePluginManifest(code);
    assert.ok(!("error" in r), `${page}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.warnings, [], page);
  }
});

test("Doku: relative Links und Anker gibt es", () => {
  for (const page of pages)
    for (const [, link] of read(page).matchAll(/\]\(([^)\s]+)\)/g)) {
      // ../../releases zeigt auf GitHub, nicht auf eine Datei.
      if (/^[a-z]+:/.test(link) || link === "../../releases") continue;
      const [path, hash] = link.split("#");
      const target = path ? new URL(path, page) : page;
      assert.ok(existsSync(target), `${page.pathname}: ${link}`);
      // Claude liest die Seiten auch als ref/ des Skills build-plugin: dort gibt es nur sie und die d.ts (pty.rs).
      if (page.href.startsWith(dir.href)) assert.ok(target.href.startsWith(dir.href) || target.href.endsWith("/src/lib/plugins/atelier-editor.d.ts"), `${page.pathname}: ${link} fehlt in ref/`);
      if (hash) assert.ok(anchors(read(target)).includes(hash), `${page.pathname}: ${link}`);
    }
});
