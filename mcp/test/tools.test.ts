import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { httpApi } from "../src/api/client.js";
import { createServer, TOOL_NAMES } from "../src/server.js";
import { startFakeApi, type FakeApi } from "./fake-api.js";
import { copyFixture } from "./helpers.js";

let fake: FakeApi;
let client: Client;
const repo = copyFixture("java-shop");
const STDIO_ENTRY = join(dirname(fileURLToPath(import.meta.url)), "../src/index.js");

before(async () => {
  fake = await startFakeApi();
  const server = createServer(httpApi(fake.url));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
});
after(async () => { await client.close(); await fake.close(); });

async function call(name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  const text = r.content[0].text;
  return { text, isError: !!r.isError, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
}

test("every contract tool is exposed with a description and an input schema", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());
  for (const t of tools) {
    assert.ok((t.description ?? "").length > 60, `${t.name} description too thin`);
    assert.equal(t.inputSchema.type, "object");
  }
});

test("env_start registers the repo, waits for ready and returns a compact env", async () => {
  const r = await call("env_start", { repo, branch: "feat/x" });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.status, "ready");
  assert.equal(r.json.branch, "feat/x");
  assert.deepEqual(r.json.services.map((s: any) => `${s.name}:${s.status}:${s.port}`), ["orders:ready:18081", "billing:ready:18082"]);
  assert.ok(r.json.resources.includes("queue.order-events (sqs) ready"));
  assert.ok(fake.calls.includes("POST /api/repos") && fake.calls.includes("POST /api/envs"));
  assert.equal(r.json.hint, undefined);
  const again = await call("env_start", { repo, branch: "feat/x" });
  assert.match(again.json.hint, /already running.*env_stop, then env_start/);
});

test("env_status finds the env by repo + branch and lists all envs", async () => {
  const one = await call("env_status", { repo, branch: "feat/x" });
  assert.equal(one.json.env, "e1");
  const all = await call("env_status", {});
  assert.deepEqual(all.json.envs, [{ env: "e1", repo: "r1", branch: "feat/x", status: "ready" }]);
  const missing = await call("env_status", { repo, branch: "nope" });
  assert.ok(missing.isError && /No running env/.test(missing.text));
});

test("list_entrypoints and send with a preset return a short run summary", async () => {
  const l = await call("list_entrypoints", { env: "e1" });
  assert.deepEqual(l.json.entrypoints[0], { id: "create-order", kind: "http", target: "POST /orders on orders", presets: [{ name: "Simple order", body: { sku: "A1", qty: 2 } }] });
  const s = await call("send", { env: "e1", entrypoint: "create-order", preset: "Simple order", body: { sku: "Z9", qty: 1 } });
  assert.equal(s.isError, false, s.text);
  assert.equal(s.json.response.status, 201);
  assert.match(s.json.response.body, /more chars\)$/, "large body is clipped");
  assert.deepEqual(s.json.run.db, ["insert db.orders.orders pk={\"id\":7}"]);
  assert.equal(s.json.run.queues.length, 1);
  assert.equal(s.json.run.stubs[0].name, "payments");
  assert.equal(s.json.run.errorsAndWarnings.length, 1);
  assert.equal(s.json.run.eventCounts.log, 2);
  assert.ok(s.text.length < 3000, `send output ${s.text.length} chars`);
  // the preset's headers were used and the body override won
  const sent = [...fake.state.runs.values()][0].request;
  assert.deepEqual(sent, { entrypoint: "create-order", headers: { "x-test": "1" }, body: { sku: "Z9", qty: 1 } });
  const bad = await call("send", { env: "e1", entrypoint: "create-order", preset: "Nope" });
  assert.ok(bad.isError && /has no preset "Nope". It has: Simple order/.test(bad.text));
});

test("read_logs is bounded, filtered and clipped", async () => {
  const r = await call("read_logs", { env: "e1", limit: 500 }).catch((e) => ({ isError: true, text: String(e), json: undefined }));
  assert.ok(r.isError, "limit above 200 is rejected by the schema");
  const d = await call("read_logs", { env: "e1" });
  assert.equal(d.json.lines.length, 50);
  assert.ok(d.json.lines.every((l: string) => l.length <= 330));
  const e = await call("read_logs", { env: "e1", level: "error", limit: 3 });
  assert.equal(e.json.lines.length, 3);
  assert.ok(e.json.lines.every((l: string) => / ERROR boom/.test(l)));
  const svc = await call("read_logs", { env: "e1", service: "orders", contains: "line 29", limit: 5 });
  assert.ok(svc.json.lines.length > 0 && svc.json.lines.every((l: string) => /orders INFO line 29/.test(l)));
  assert.ok(fake.calls.some((c) => c.startsWith("GET /api/envs/e1/logs?service=orders")));
});

test("db_rows lists tables, limits rows and clips cells", async () => {
  const t = await call("db_rows", { env: "e1", resource: "db.orders" });
  assert.deepEqual(t.json.tables, ["orders", "order_lines"]);
  const r = await call("db_rows", { env: "e1", resource: "db.orders", table: "orders" });
  assert.equal(r.json.rows.length, 20);
  assert.deepEqual(r.json.columns, ["id int", "sku text", "qty int", "note text"]);
  assert.match(r.json.rows[0].note, /more chars\)$/);
  const w = await call("db_rows", { env: "e1", resource: "db.orders", table: "orders", where: { sku: "B2" }, limit: 5 });
  assert.equal(w.json.rows.length, 5);
  assert.ok(w.json.rows.every((x: any) => x.sku === "B2") && /more rows matched/.test(w.json.more));
  const missing = await call("db_rows", { env: "e1", resource: "db.orders", table: "ghost" });
  assert.ok(missing.isError && /Unknown database or table/.test(missing.text));
});

test("queue_history returns depth and the last events, clipped", async () => {
  const q = await call("queue_history", { env: "e1", resource: "queue.order-events", limit: 5 });
  assert.equal(q.json.depth, 1);
  assert.equal(q.json.total, 41);
  assert.equal(q.json.events.length, 5);
  assert.equal(q.json.events.at(-1).state, "arrived");
  assert.match(q.json.events.at(-2).body, /more chars\)$/);
});

test("run_scenario, env_reset and env_stop call the API and report plainly", async () => {
  const ok = await call("run_scenario", { env: "e1", name: "happy" });
  assert.deepEqual(ok.json, { env: "e1", scenario: "happy", pass: true, steps: [{ step: 1, ok: true, detail: "201" }] });
  const bad = await call("run_scenario", { env: "e1", name: "sad" });
  assert.equal(bad.json.pass, false);
  assert.equal(bad.json.steps[1].detail, "expected 1 row in orders, found 0");
  assert.equal((await call("env_reset", { env: "e1" })).json.reset, true);
  assert.ok(fake.calls.includes("POST /api/envs/e1/reset"));
  assert.equal((await call("env_stop", { repo, branch: "feat/x" })).json.stopped, true);
  assert.ok(fake.calls.includes("DELETE /api/envs/e1"));
});

test("the built stdio server starts, lists every tool and answers analyze_repo", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [STDIO_ENTRY], env: { ...process.env, VERILIZER_URL: fake.url } as Record<string, string> });
  const c = new Client({ name: "stdio-test", version: "0" });
  await c.connect(transport);
  assert.equal((await c.listTools()).tools.length, TOOL_NAMES.length);
  const r = (await c.callTool({ name: "analyze_repo", arguments: { repo } })) as { content: Array<{ text: string }> };
  assert.equal(JSON.parse(r.content[0].text).services.length, 2);
  const s = (await c.callTool({ name: "env_status", arguments: {} })) as { content: Array<{ text: string }>; isError?: boolean };
  assert.ok(!s.isError && "envs" in JSON.parse(s.content[0].text), "VERILIZER_URL is honoured");
  await c.close();
});

test("file tools work through MCP too, and a down server gives a plain error", async () => {
  const a = await call("analyze_repo", { repo, service: "billing" });
  assert.deepEqual(a.json.services.map((s: any) => s.name), ["billing"]);
  const v = await call("validate_config", { repo, yaml: "version: 1\nservices: {}\n" });
  assert.ok(v.isError && v.json.errors.some((e: string) => /at least one service/.test(e)));

  const server = createServer(httpApi("http://127.0.0.1:1"));
  const [x, y] = InMemoryTransport.createLinkedPair();
  await server.connect(x);
  const c2 = new Client({ name: "t2", version: "0" });
  await c2.connect(y);
  const r = (await c2.callTool({ name: "env_status", arguments: {} })) as { content: Array<{ text: string }>; isError?: boolean };
  assert.ok(r.isError);
  assert.match(r.content[0].text, /The Verilizer server at http:\/\/127\.0\.0\.1:1 is not reachable/);
  await c2.close();
});
