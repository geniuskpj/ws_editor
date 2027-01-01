/** M3(2) XSS regression suite — node-testable parts of the preview pipeline.
 *  Full-pipeline hook coverage runs in the headless browser suite (DOMPurify
 *  hooks need a DOM; render.ts is fail-closed without one). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { __internals } from "../src/ui/preview/render";

const { normalizeInput, uriPolicy, forbidTags } = __internals;

test("normalizeInput strips BOM and CRLF", () => {
  assert.equal(normalizeInput("\uFEFFa\r\nb\rc"), "a\nb\nc");
  assert.equal(normalizeInput("plain"), "plain");
});

test("uriPolicy allows safe schemes", () => {
  assert.equal(uriPolicy("https://example.com/a"), true);
  assert.equal(uriPolicy("http://example.com"), true);
  assert.equal(uriPolicy("mailto:a@b.c"), true);
  assert.equal(uriPolicy("#anchor"), true);
  assert.equal(uriPolicy("relative/path.txt"), true);
});

test("uriPolicy blocks script-ish schemes", () => {
  assert.equal(uriPolicy("javascript:alert(1)"), false);
  assert.equal(uriPolicy("vbscript:x"), false);
  assert.equal(uriPolicy("data:text/html,<script>1</script>"), false);
  assert.equal(uriPolicy("file:///etc/passwd"), false);
});

test("uriPolicy blocks UNC and protocol-relative", () => {
  assert.equal(uriPolicy("\\u005C\u005Cserver\u005Cshare"), false);
  assert.equal(uriPolicy("//evil.example/x"), false);
  assert.equal(uriPolicy("/\u005Cevil"), false); // / mixed separator
});

test("uriPolicy data: allows ONLY raster base64 images", () => {
  assert.equal(uriPolicy("data:image/png;base64,iVBORw0KGgo="), true);
  assert.equal(uriPolicy("data:image/jpeg;base64,x"), true); // single char IS valid b64 alphabet
  assert.equal(uriPolicy("data:image/svg+xml;base64,AAAA"), false); // svg never
  assert.equal(uriPolicy("data:image/png,percent%20encoded"), false); // % not in b64 alphabet
});

test("control chars in URIs rejected", () => {
  assert.equal(uriPolicy("java\tscript:alert(1)"), false);
  assert.equal(uriPolicy("https://x/\u0000"), false);
});

test("forbidTags covers script-vector tags", () => {
  for (const t of ["script", "iframe", "object", "embed", "svg", "math", "foreignobject", "use", "base", "meta", "link"]) {
    assert.ok(forbidTags.includes(t), `missing forbid tag: ${t}`);
  }
});
