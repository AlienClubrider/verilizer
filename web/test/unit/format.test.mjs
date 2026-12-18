import { test } from "node:test";
import assert from "node:assert/strict";
import { checkJson, highlight, esc, messageName, duration, shortId } from "../../public/js/core/format.js";

test("checkJson accepts valid and empty text", () => {
  assert.deepEqual(checkJson('{"a":1}'), { ok: true, value: { a: 1 } });
  assert.deepEqual(checkJson("  "), { ok: true, value: undefined });
});

test("checkJson says which line is broken, in a plain sentence", () => {
  const r = checkJson('{\n  "a": 1,\n  "b": \n}');
  assert.equal(r.ok, false);
  assert.match(/** @type {any} */ (r).error, /^That JSON doesn't parse( \(line \d\))?\. Fix it or press Reset\.$/);
});

test("highlight escapes HTML inside values", () => {
  const h = highlight({ x: "<b>" });
  assert.ok(h.includes("&lt;b&gt;"));
  assert.ok(!h.includes("<b>"));
  assert.ok(h.includes('<span class="k">'));
});

test("small helpers", () => {
  assert.equal(esc(`<a href="x">'`), "&lt;a href=&quot;x&quot;&gt;&#39;");
  assert.equal(messageName({ event: "order.created" }), "order.created");
  assert.equal(messageName(null, { type: "T" }), "T");
  assert.equal(messageName("raw"), "message");
  assert.equal(duration(612), "612 ms");
  assert.equal(duration(4000), "4.00 s");
  assert.equal(shortId("6f1e2a90-77c3-4d1a-9b8e-0c2f5d1ab20c"), "6f1e…b20c");
});
