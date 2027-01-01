import { test } from "node:test";
import assert from "node:assert/strict";
import { mdLink } from "./mdlink.ts";

test("mdLink: nur http(s) ins Web, nur Relatives an die Erweiterung", () => {
  for (const h of ["https://a.b/c", "HTTP://a.b", " \thttp://a.b"]) assert.equal(mdLink(h), "web", h);
  for (const h of ["x.md", "../x.md", "docs/a%20b.md#t", "/x", "?q=1", "a/b:c"]) assert.equal(mdLink(h), "relative", h);
  for (const h of ["javascript:alert(1)", "JaVaScRiPt:1", " javascript:1", "java\tscript:1", "java\nscript:1", "\x01javascript:1", "file:///C:/x", "data:text/html,x", "vbscript:x", "mailto:a@b", "C:/x", "//host/x", "\\\\host\\x", "/\\host", "/\t/host", "#a", "", "http://["])
    assert.equal(mdLink(h), "none", JSON.stringify(h));
});
