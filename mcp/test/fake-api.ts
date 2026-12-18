// A small in-memory stand-in for the Verilizer server's HTTP API, shaped exactly as docs/CONTRACT.md
// ("HTTP API" + "Response shapes"). Used only by tests; the integrator connects the real server.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeApi { url: string; calls: string[]; state: FakeState; close(): Promise<void> }

interface FakeState {
  repos: Array<{ id: string; name: string; path: string }>;
  envs: Array<Record<string, any>>;
  runs: Map<string, Record<string, any>>;
  logs: Array<Record<string, any>>;
  rows: Array<Record<string, unknown>>;
  queue: Array<Record<string, any>>;
  wizTests: Map<string, string>; // "branch\0path" -> content
  wizRuns: Array<Record<string, any>>;
}

export async function startFakeApi(): Promise<FakeApi> {
  const state: FakeState = {
    repos: [], envs: [], runs: new Map(),
    logs: Array.from({ length: 300 }, (_, i) => ({
      id: i + 1, ts: 1766000000000 + i, type: "log", service: i % 2 ? "orders" : "billing",
      level: i % 50 === 0 ? "error" : "info", message: i % 50 === 0 ? `boom ${i}` : `line ${i} ${"x".repeat(i === 299 ? 1000 : 10)}`,
      fields: {}, raw: "", format: "text",
    })),
    rows: Array.from({ length: 150 }, (_, i) => ({ id: i + 1, sku: i % 3 ? "A1" : "B2", qty: i, note: "n".repeat(i === 0 ? 900 : 3) })),
    queue: [],
    wizTests: new Map(), wizRuns: [],
  };
  const calls: string[] = [];
  let seq = 0;

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const read = (req: IncomingMessage) => new Promise<any>((resolve) => {
    let d = "";
    req.on("data", (c) => (d += c));
    req.on("end", () => resolve(d ? JSON.parse(d) : undefined));
  });

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    const p = url.pathname.split("/").filter(Boolean).map(decodeURIComponent); // ["api", ...]
    calls.push(`${req.method} ${url.pathname}${url.search}`);
    const body = req.method === "GET" || req.method === "DELETE" ? undefined : await read(req);
    const env = p[1] === "envs" && p[2] ? state.envs.find((e) => e.id === p[2]) : undefined;
    if (p[1] === "envs" && p[2] && !env) return json(res, 404, { error: `There is no env ${p[2]}.` });
    const route = `${req.method} /${p.map((s, i) => (i === 2 && (p[1] === "envs" || p[1] === "repos") ? ":id" : s)).join("/")}`;

    switch (true) {
      case route === "GET /api/repos": return json(res, 200, state.repos);
      case route === "POST /api/repos": {
        const r = { id: `r${state.repos.length + 1}`, name: body.path.split("/").pop(), path: body.path };
        state.repos.push(r);
        return json(res, 201, r);
      }
      case route === "GET /api/repos/:id/branches":
        return json(res, 200, [{ name: "main", default: true, changed: 0 }, { name: "feat/x", default: false, changed: 3 }]);
      case route === "GET /api/envs": return json(res, 200, state.envs);
      case route === "POST /api/envs": {
        if (!state.repos.some((r) => r.id === body.repo)) return json(res, 400, { error: `Unknown repo ${body.repo}.` });
        // like the real server: a running env for this repo + branch is returned as it is
        const running = state.envs.find((x: any) => x.repo === body.repo && x.branch === body.branch && (x.status === "ready" || x.status === "starting"));
        if (running) return json(res, 202, running);
        const e = {
          id: `e${state.envs.length + 1}`, repo: body.repo, branch: body.branch, status: "starting",
          services: [{ name: "orders", status: "starting", port: 18081 }, { name: "billing", status: "starting", port: 18082 }],
          resources: [{ name: "db.orders", type: "postgres", status: "ready" }, { name: "queue.order-events", type: "sqs", status: "ready", producers: ["orders"], consumers: ["billing"] }],
        };
        state.envs.push(e);
        return json(res, 201, e);
      }
      case route === "GET /api/envs/:id":
        if (env!.status === "starting") { env!.status = "ready"; env!.services.forEach((s: any) => (s.status = "ready")); }
        return json(res, 200, env);
      case route === "DELETE /api/envs/:id": env!.status = "stopped"; return json(res, 200, { ok: true });
      case route === "POST /api/envs/:id/reset": state.queue = []; return json(res, 200, { ok: true });
      case route === "GET /api/envs/:id/entrypoints":
        return json(res, 200, [
          { id: "create-order", kind: "http", service: "orders", method: "POST", path: "/orders", source: "orders/src/OrderController.java:18",
            presets: [{ name: "Simple order", headers: { "x-test": "1" }, body: { sku: "A1", qty: 2 } }] },
          { id: "order-event", kind: "sqs", queue: "queue.order-events", presets: [{ name: "Order placed", headers: {}, body: { orderId: 1 } }] },
        ]);
      case route === "POST /api/envs/:id/send": {
        const runId = `run${++seq}`;
        const now = 1766000100000;
        const events = [
          { id: 1000 + seq, ts: now, runId, type: "run", state: "started", entrypoint: body.entrypoint },
          { id: 1001 + seq, ts: now + 5, runId, type: "log", service: "orders", level: "info", message: "creating order", fields: { sku: body.body?.sku }, raw: "", format: "json" },
          { id: 1002 + seq, ts: now + 9, runId, type: "db", resource: "db.orders", table: "orders", op: "insert", pk: { id: 7 }, row: { id: 7, sku: body.body?.sku }, changed: [] },
          { id: 1003 + seq, ts: now + 12, runId, type: "queue", resource: "queue.order-events", messageId: "m1", state: "arrived", body: { orderId: 7 }, attributes: {} },
          { id: 1004 + seq, ts: now + 14, runId, type: "stub", name: "payments", request: { method: "POST", path: "/charge" }, response: { status: 200 } },
          { id: 1005 + seq, ts: now + 20, runId, type: "log", service: "billing", level: "warn", message: "slow invoice", fields: {}, raw: "", format: "text" },
          { id: 1006 + seq, ts: now + 30, runId, type: "run", state: "finished", entrypoint: body.entrypoint },
        ];
        state.queue.push(events[3]);
        state.runs.set(runId, { runId, entrypoint: body.entrypoint, state: "finished", startedAt: now, finishedAt: now + 30, request: body, response: { status: 201, headers: {}, body: { id: 7 }, ms: 12 }, events });
        return json(res, 200, { runId, response: { status: 201, headers: {}, body: { id: 7, echo: body, big: "y".repeat(5000) }, ms: 12 } });
      }
      case route === "GET /api/envs/:id/runs":
        return json(res, 200, [...state.runs.values()].map(({ runId, entrypoint, state: s, startedAt, finishedAt }) => ({ runId, entrypoint, state: s, startedAt, finishedAt })));
      case /^GET \/api\/envs\/:id\/runs\/[^/]+$/.test(route): {
        const r = state.runs.get(p[4]);
        return r ? json(res, 200, r) : json(res, 404, { error: "No such run." });
      }
      case route === "GET /api/envs/:id/db/db.orders/tables": return json(res, 200, ["orders", "order_lines"]);
      case /^GET \/api\/envs\/:id\/db\/db\.orders\/tables\/orders$/.test(route): {
        const limit = Number(url.searchParams.get("limit") ?? 50);
        return json(res, 200, { columns: [{ name: "id", type: "int" }, { name: "sku", type: "text" }, { name: "qty", type: "int" }, { name: "note", type: "text" }], pk: ["id"], rows: state.rows.slice(0, limit) });
      }
      case /^GET \/api\/envs\/:id\/db\//.test(route): return json(res, 404, { error: `Unknown database or table.` });
      case route === "GET /api/envs/:id/queues/queue.order-events":
        return json(res, 200, { depth: 1, history: [...Array.from({ length: 40 }, (_, i) => ({ id: i, ts: 1766000000000 + i, type: "queue", resource: "queue.order-events", messageId: `old${i}`, state: i % 2 ? "deleted" : "arrived", body: { n: i, pad: "p".repeat(i === 39 ? 2000 : 1) }, attributes: {} })), ...state.queue] });
      case route === "GET /api/envs/:id/logs": {
        let logs = state.logs.filter((l) => !url.searchParams.get("service") || l.service === url.searchParams.get("service"));
        const before = url.searchParams.get("before");
        if (before) logs = logs.filter((l) => l.id < Number(before));
        return json(res, 200, logs.slice(-Number(url.searchParams.get("limit") ?? 100)));
      }
      case /^POST \/api\/envs\/:id\/scenarios\/[^/]+\/run$/.test(route):
        return p[4] === "happy"
          ? json(res, 200, { pass: true, steps: [{ ok: true, detail: "201" }] })
          : json(res, 200, { pass: false, steps: [{ ok: true }, { ok: false, detail: "expected 1 row in orders, found 0" }] });
      case route === "GET /api/repos/:id/wizualizer/tests": {
        const b = url.searchParams.get("branch");
        return json(res, 200, [...state.wizTests.keys()].filter((k) => k.startsWith(`${b}\0`)).map((k) => ({ path: k.split("\0")[1], bytes: 1, updatedAt: 1 })));
      }
      case route === "PUT /api/repos/:id/wizualizer/tests": {
        if (!/test_[^/]*\.py$|Test\.java$/.test(body.path)) return json(res, 400, { error: `${body.path} is not a test file Wizualizer records.` });
        const k = `${body.branch}\0${body.path}`;
        const replaced = state.wizTests.has(k);
        state.wizTests.set(k, body.content);
        return json(res, 200, { path: body.path, bytes: body.content.length, updatedAt: 1, language: "python", replaced });
      }
      case route === "DELETE /api/repos/:id/wizualizer/tests": {
        const k = `${url.searchParams.get("branch")}\0${url.searchParams.get("path")}`;
        if (!state.wizTests.delete(k)) return json(res, 404, { error: "There is no such temporary test." });
        return json(res, 200, { ok: true });
      }
      case route === "POST /api/repos/:id/wizualizer/runs": {
        const tests = [...state.wizTests.keys()].filter((k) => k.startsWith(`${body.branch}\0`)).map((k) => k.split("\0")[1]);
        if (!tests.length) return json(res, 400, { error: `There are no temporary tests for ${body.branch} yet.` });
        const r = {
          id: `w${state.wizRuns.length + 1}`, repo: p[2], branch: body.branch, base: "main", head: "abc", state: "running", startedAt: 1766000000000 + state.wizRuns.length,
          changedFiles: ["inventory/stock.py"], testFiles: tests, polls: 0,
          tests: [
            { id: "tests/test_v.py::test_ok", file: tests[0], outcome: "passed", html: "a.html", focus: "inventory/stock.py:16", lines: { "inventory/stock.py": { 18: "ran", 19: "not_run", 20: "ran" } } },
            { id: "tests/test_v.py::test_refused", file: tests[0], outcome: "failed", message: "AssertionError: 409 != 200", html: "b.html", lines: { "inventory/stock.py": { 18: "ran", 19: "ran", 21: "not_run" } } },
          ],
          summary: { tests: 2, passed: 1, failed: 1, changedLines: { ran: 3, notRun: 1, measured: 4 } },
        };
        state.wizRuns.unshift(r);
        return json(res, 202, r);
      }
      case route === "GET /api/repos/:id/wizualizer/runs":
        return json(res, 200, state.wizRuns.filter((r) => r.branch === url.searchParams.get("branch")));
      case /^GET \/api\/repos\/:id\/wizualizer\/runs\/[^/]+$/.test(route): {
        const r = state.wizRuns.find((x) => x.id === p[5]);
        if (!r) return json(res, 404, { error: "There is no such run." });
        if (r.state === "running" && ++r.polls >= 2) r.state = "finished";
        return json(res, 200, r);
      }
      default: return json(res, 404, { error: `The fake API has no route ${route}.` });
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, calls, state, close: () => new Promise((r) => server.close(() => r())) };
}
