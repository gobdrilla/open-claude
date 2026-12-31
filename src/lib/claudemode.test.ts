import { test } from "node:test";
import assert from "node:assert/strict";
import { bannerText, effortOf, modeOf, tabState } from "./claudemode.ts";

test("modeOf", () => {
  assert.equal(modeOf(["❯ ", "  ▸▸ auto mode on (shift+tab to cycle)"]), "auto");
  assert.equal(modeOf(["❯ hallo", "  ⏸ plan mode on (shift+tab to cycle)"]), "plan");
  assert.equal(modeOf(["❯ ", "  ? for shortcuts"]), "default");
  assert.equal(modeOf(["❯ ", "  ⏸ manual mode on"]), "default");
  assert.equal(modeOf(["  Manage MCP servers", "  ❯ brain · connected"]), undefined, "Liste in /mcp");
  assert.equal(modeOf(["❯ /model", "  Showing detailed transcript · ctrl+o to toggle · ? for shortcuts"]), undefined, "alter Befehl im Verlauf");
  // Dialog offen: unbekannt statt falsch Manuell
  assert.equal(modeOf(["  Manage MCP servers", "  Esc to close"]), undefined);
});

test("effortOf", () => {
  assert.equal(effortOf(["                       ◐ medium · /effort", "────", "❯ "]), "medium");
  assert.equal(effortOf(["  ● xhigh · /effort"]), "xhigh");
  assert.equal(effortOf(["❯ ", "  ▸▸ auto mode on"]), undefined);
  // Fliesstext im Chat zaehlt nicht
  assert.equal(effortOf(["setz /effort auf high"]), undefined);
});

test("tabState", () => {
  assert.equal(tabState(undefined, { busy: true }, true), "run");
  assert.equal(tabState("run", { busy: false, waiting: true }, true), "ask");
  // fertig, aber gerade angesehen: kein Hinweis
  assert.equal(tabState("run", { busy: false }, true), undefined);
  assert.equal(tabState("run", { busy: false }, false), "done");
  assert.equal(tabState("done", { busy: false }, false), "done");
  assert.equal(tabState("done", { busy: false }, true), undefined);
  // Rueckfrage beantwortet ohne neuen Turn (abgelehnt): nicht als fertig melden
  assert.equal(tabState("ask", { busy: false }, false), undefined);
  assert.equal(tabState(undefined, null, false), undefined);
});

test("bannerText", () => {
  assert.equal(bannerText("projekt", { tool: "Bash", summary: "npm i" }), "projekt: Bash »npm i« wartet");
  assert.equal(bannerText("p", { tool: "Rückfrage", summary: "" }), "p: Rückfrage wartet");
  // aeltere Mod ohne waitingFor
  assert.equal(bannerText("p", undefined), "p: Claude wartet");
});
