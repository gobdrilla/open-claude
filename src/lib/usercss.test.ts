import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { cssFiller, ruleSpot, type CssError } from "./usercss.ts";

const tick = () => new Promise((r) => setTimeout(r, 5));

function rig() {
  const sheet = { text: "", replaceSync: (t: string) => void (sheet.text = t) };
  const open = new Map<string, { ok: () => void; bad: () => void }>();
  let error: CssError | null = null;
  const check = (css: string) =>
    new Promise<string>((res, rej) => open.set(css, { ok: () => res(`checked ${css}`), bad: () => rej({ line: 1, column: 2, message: css }) }));
  const fill = cssFiller(sheet, check, (e) => (error = e), 0);
  const answer = async (css: string, ok = true) => {
    await tick();
    open.get(css)![ok ? "ok" : "bad"]();
    await tick();
  };
  return { sheet, fill, answer, error: () => error };
}

test("theme css: a late answer for an older text or theme does not win", async () => {
  const { sheet, fill, answer } = rig();
  fill("a", "one");
  fill("b", "two");
  await answer("two");
  await answer("one");
  assert.equal(sheet.text, "checked two");
  fill("b", "three");
  await tick();
  fill("c", "");
  await answer("three");
  assert.equal(sheet.text, "");
});

test("theme css: invalid keeps the last state while editing, empties on theme change", async () => {
  const { sheet, fill, answer, error } = rig();
  fill("a", "bad start");
  await answer("bad start", false);
  assert.equal(sheet.text, "");
  fill("a", "good");
  await answer("good");
  fill("a", "typo");
  await answer("typo", false);
  assert.equal(sheet.text, "checked good");
  assert.equal(error()?.column, 2);
  fill("b", "broken");
  await answer("broken", false);
  assert.equal(sheet.text, "");
  // switched, then edited before the first answer came: the other theme's css must not stay
  fill("a", "good");
  await answer("good");
  fill("b", "x");
  fill("b", "y");
  await answer("y", false);
  assert.equal(sheet.text, "");
});

test("theme css: a new rule never lands inside a rule, selector or comment", () => {
  // | is the cursor, ^ the spot
  for (const [css, want] of [
    ["|", "^"],
    ["a {}\n|", "a {}\n^"],
    ["a {\n  |\n}\nb {}", "a {\n  \n}^\nb {}"],
    ["@media print { a { | } } b {}", "@media print { a {  } }^ b {}"],
    ["a { content: \"}\"; | }", "a { content: \"}\";  }^"],
    ["/* { */ |a {}", "/* { */ ^a {}"],
    ["/* x | y */ a {}", "/* x  y */^ a {}"],
    ["a { color: red|", "^a { color: red"],
    ["a {}\nb { |", "a {}\n^b { "],
    ["a {} /* x |", "a {} ^/* x "],
    ["/*/|", "^/*/"],
    [".foo| .bar { } c {}", ".foo .bar { }^ c {}"],
    ["@media |screen { a{} }", "@media screen { a{} }^"],
    ["a {}\n.fo|", "a {}\n^.fo"],
    ["|.foo {}", "^.foo {}"],
    ["@import x;| a {}", "@import x;^ a {}"],
  ]) {
    const text = css.replace("|", "");
    const at = ruleSpot(text, css.indexOf("|"));
    assert.equal(`${text.slice(0, at)}^${text.slice(at)}`, want, css);
  }
});

test("theme css: no second path into a sheet", () => {
  const src = new URL("../", import.meta.url);
  const files = (readdirSync(src, { recursive: true }) as string[])
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => /\.(ts|js|svelte|html)$/.test(f) && !f.endsWith(".test.ts") && !f.endsWith(".d.ts"));
  const using = (re: RegExp) => files.filter((f) => re.test(readFileSync(new URL(f, src), "utf8"))).sort();
  assert.deepEqual(using(/replaceSync|insertRule/), ["lib/usercss.ts"]);
  assert.deepEqual(using(/adoptedStyleSheets|new CSSStyleSheet/), ["lib/themes.svelte.ts"]);
  assert.deepEqual(using(/theme_css_check/), ["lib/themes.svelte.ts", "lib/usercss.ts"]);
  // the raw text of a theme is read only to be checked, validated and edited as plain text
  assert.deepEqual(using(/(\bth|current\(\))\.css\b/), ["lib/components/theme/CssTab.svelte", "lib/components/theme/ThemeTab.svelte", "lib/themes.svelte.ts"]);
});
