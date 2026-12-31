import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { StateField } from "@codemirror/state";
import { foreign } from "./plugins/cmprobe.ts";

test("cmprobe: fremdes CodeMirror erkennen, ohne StateField.create laufen zu lassen", () => {
  // Der CJS-Bau ist eine zweite Instanz mit eigenen Klassen, wie ein mitgebuendeltes CodeMirror.
  const other: typeof import("@codemirror/state") = createRequire(import.meta.url)("@codemirror/state");
  let ran = 0;
  const field = () => ({ create: () => ++ran, update: (v: number) => v });
  assert.equal(foreign([other.StateField.define(field())]), true);
  assert.equal(foreign([other.EditorState.tabSize.of(2)]), true);
  assert.equal(foreign([StateField.define(field())]), false);
  assert.equal(ran, 0);
});
