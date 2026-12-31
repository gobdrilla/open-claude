import { test } from "node:test";
import assert from "node:assert/strict";
import { sender, stream } from "./plugins/stream.ts";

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

test("stdin: bei full noch einmal, in Reihenfolge und nichts doppelt; Grenze und Prozessende", async () => {
  const got: number[] = [];
  let full = 3;
  let gone = false;
  const failed: unknown[] = [];
  const queue = sender(() => gone, (e) => failed.push(e), 10, 1);
  const msg = (n: number) => async () => {
    if (n === 1 && full-- > 0) throw "full";
    got.push(n);
  };
  assert.ok(queue(4, msg(1)) && queue(4, msg(2)));
  assert.equal(queue(4, msg(9)), false);
  assert.ok(queue(0, msg(3)));
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(got, [1, 2, 3]);
  // Endlos voll: erst das Prozessende beendet das Warten, auch fuer die dahinter.
  full = Infinity;
  queue(20, msg(1));
  queue(0, msg(4));
  await new Promise((r) => setTimeout(r, 20));
  gone = true;
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([got, failed], [[1, 2, 3], []]);
  assert.ok(queue(8, msg(5)), "Zaehler wieder frei");
});
