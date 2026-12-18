import { test } from "node:test";
import assert from "node:assert/strict";
import { stream } from "./plugins/stream.ts";

test("stream: puffert bis zum ersten Listener, danach direkt", () => {
  const s = stream();
  s.push("a");
  s.push("b");
  const got: string[] = [];
  s.listen((v) => got.push(v));
  s.push("c");
  assert.deepEqual(got, ["a", "b", "c"]);
});

test("stream: ohne Listener begrenzt, Aeltestes faellt weg, Neuestes bleibt ganz", () => {
  const s = stream(10);
  for (let i = 0; i < 100_000; i++) s.push(String(i % 10));
  s.push("x".repeat(50));
  const got: string[] = [];
  s.listen((v) => got.push(v));
  assert.deepEqual(got, ["x".repeat(50)]);
  const t = stream(10);
  for (const v of ["aaaa", "bbbb", "cccc", "dddd"]) t.push(v);
  const g2: string[] = [];
  t.listen((v) => g2.push(v));
  assert.deepEqual(g2, ["cccc", "dddd"]);
});
