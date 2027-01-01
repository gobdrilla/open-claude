import { test } from "node:test";
import assert from "node:assert/strict";
import { dirKey, droppedWith, remoteHost } from "./gitstore.logic.ts";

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

test("remoteHost: URL and scp forms have a host, local paths none", () => {
  for (const u of ["https://github.com/a/b.git", "ssh://git@github.com:22/a/b", "git@github.com:a/b.git", "github.com:a/b"]) assert.equal(remoteHost(u), "github.com", u);
  for (const u of ["../remote.git", "../../remote", "/srv/x.git", "C:\\x\\y.git", "C:/x/y.git", "file:///srv/x.git", "\\\\server\\share\\x"]) assert.equal(remoteHost(u), "", u);
});
