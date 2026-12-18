import { test } from "node:test";
import assert from "node:assert/strict";
import { sseParser, openStream } from "../../public/js/core/stream.js";

test("the SSE parser joins chunks and reads id + data", () => {
  const p = sseParser();
  assert.deepEqual(p.push("retry: 1000\n\nid: 4\ndata: {\"a\""), []);
  assert.deepEqual(p.push(":1}\n\n: ping\n\nid: 5\r\ndata: {}\r\n\r\n"), [
    { id: "4", data: '{"a":1}' },
    { id: "5", data: "{}" },
  ]);
});

/** A fake fetch that serves scripted SSE bodies, one per connection. */
function fakeFetch(bodies, seen) {
  let n = 0;
  return async (url, init) => {
    seen.push(init.headers["Last-Event-ID"] ?? null);
    const body = bodies[n++];
    if (body === undefined) return new Promise(() => {}); // hang: stay "connected"
    if (body === 500) return { ok: false, status: 500, body: null };
    const enc = new TextEncoder();
    return {
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(body));
          c.close(); // the server drops us
        },
      }),
    };
  };
}

const ev = (id) => `id: ${id}\ndata: ${JSON.stringify({ id, type: "log", raw: `line ${id}` })}\n\n`;

test("after a drop it reconnects with Last-Event-ID and drops repeats", async () => {
  const got = [];
  const states = [];
  const seen = [];
  const s = openStream({
    url: "/e",
    onEvent: (e) => got.push(e.id),
    onState: (x) => states.push(x),
    fetchImpl: fakeFetch([ev(1) + ev(2), 500, ev(2) + ev(3)], seen),
    retryMs: [5],
  });
  await new Promise((r) => setTimeout(r, 80));
  s.close();
  assert.deepEqual(got, [1, 2, 3]);
  assert.deepEqual(seen, [null, "2", "2", "3"]);
  assert.ok(states.includes("reconnecting"));
  assert.equal(states.at(-1), "closed");
});
