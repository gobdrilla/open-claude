import { test } from "node:test";
import assert from "node:assert/strict";
import { hint, initOptions, installReason, serverFor, SERVERS, setForeign } from "./servers.ts";
import { en } from "./en.ts";

test("Zuordnung nach Endung: jeder Server steht in der Tabelle", () => {
  for (const p of "a.ts a.TSX b/c.mjs a.svelte a.rs a.pyi a.go a.h a.hxx a.cs a.swift a.json a.jsonc a.less a.htm a.yml".split(" ")) assert.ok(SERVERS[serverFor(p)!.server], p);
  assert.deepEqual(serverFor("src/App.TSX"), { server: "typescript", languageId: "typescriptreact" });
  for (const p of ["a.json5", "README", "x.rs/Makefile"]) assert.equal(serverFor(p), null);
});

test("Grund einer gescheiterten Installation ohne npm-Rauschen", () => {
  const npm = "npm error code EPERM\nnpm error syscall rename\nnpm error\nnpm error The operation was rejected.\nnpm error A complete log of this run can be found in: C:\\x.log\n";
  assert.equal(installReason(npm), "code EPERM\nsyscall rename\nThe operation was rejected.");
  assert.equal(installReason("npm ERR! code E404\r\nnpm ERR! 404 Not Found\r\n"), "code E404\n404 Not Found");
  assert.equal(installReason("go: no network\n"), "go: no network");
  assert.equal(installReason("npm error\n\n"), "");
});

test("typescript bekommt das Svelte-Plugin aus dem Datenordner", () => {
  assert.deepEqual((initOptions("typescript", "D") as { plugins: unknown }).plugins, [{ name: "typescript-svelte-plugin", location: "D" }]);
  assert.equal(initOptions("json", "D"), undefined);
  assert.equal(hint(SERVERS.rust), "rustup component add rust-analyzer");
});

test("englische Texte behalten die Platzhalter", () => {
  const ph = (s: string) => [...s.matchAll(/\{\w+\}/g)].sort().join();
  for (const [de, text] of Object.entries(en)) assert.equal(ph(text), ph(de), de);
});

test("Server von Erweiterungen: Tabelle geht vor, nur nix weicht", () => {
  const decl = (languages: string[]) => ({ plugin: "p", rev: "1", id: "s", title: "S", languages, command: "x" });
  setForeign([decl(["foo", "nix", "typescript"])], (p) => ({ foo: "foo", nix: "nix", ts: "typescript" })[p.slice(p.lastIndexOf(".") + 1)] ?? "");
  assert.deepEqual(serverFor("a.foo"), { server: "p/s/1", languageId: "foo" });
  assert.equal(serverFor("a.nix")!.server, "p/s/1");
  assert.equal(serverFor("a.ts")!.server, "typescript");
  setForeign([], () => "");
  assert.equal(serverFor("a.nix")!.server, "nix");
});
