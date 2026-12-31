import { test } from "node:test";
import assert from "node:assert/strict";
import { dirKey, droppedWith } from "./gitstore.logic.ts";

test("dirKey: one key per Windows spelling, other paths keep their case", () => {
  assert.equal(dirKey("C:\\Dev\\App\\"), dirKey("c:/dev/app"));
  assert.equal(dirKey("\\\\Server\\Share\\a"), "//server/share/a");
  assert.notEqual(dirKey("/home/a/App"), dirKey("/home/a/app"));
});

test("droppedWith: own submodules go, neighbours and other listed projects stay", () => {
  assert.ok(droppedWith("c:/dev/app", "c:/dev/app", ["c:/dev/app"]));
  assert.ok(droppedWith("c:/dev/app/lib", "c:/dev/app", ["c:/dev/app"]));
  assert.ok(!droppedWith("c:/dev/app-2", "c:/dev/app", ["c:/dev/app"]));
  assert.ok(!droppedWith("c:/dev/app/lib/x", "c:/dev/app", ["c:/dev/app", "c:/dev/app/lib"]));
  assert.ok(!droppedWith("c:/dev/app/lib", "c:/dev/app/lib", ["c:/dev/app", "c:/dev/app/lib"]));
});
