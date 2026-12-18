// A small stand-in for server/: implements the contract's HTTP API and SSE
// events, serves web/public at /, and plays the mock-up's story when you Send.
// Usage: PORT=8897 FAKE_SPEED=1 node dev/fake-server.mjs
// Test hooks (fake only): POST /__fake/drop closes every live stream.

import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { REPO, BRANCHES, PORTS, entrypoints, seedTables, SCENARIOS, SCRIPTS } from "./story.mjs";

const PORT = Number(process.env.PORT || 8897);
const SPEED = Number(process.env.FAKE_SPEED || 1);
const PUBLIC = fileURLToPath(new URL("../public/", import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms * SPEED));

let eventSeq = 0;
const presets = Object.fromEntries(entrypoints().map((e) => [e.id, e.presets]));
const envs = new Map();
const streams = new Set();

const envId = (repo, branch) => `${repo}--${branch.replace(/[^\w]+/g, "-")}`;

function parseLog(raw) {
  const t = raw.trim();
  if (t.startsWith("{")) {
    try {
      const o = JSON.parse(t);
      const { level = "info", msg = "", time, ...fields } = o;
      return { level: String(level).toLowerCase(), message: String(msg), fields, format: "json" };
    } catch {}
  }
  if (/^\w+=/.test(t)) {
    const o = {};
    t.replace(/(\w+)=("([^"]*)"|\S+)/g, (m, k, v, q) => (o[k] = q !== undefined ? q : isNaN(+v) ? v : +v));
    const { level = "info", msg = "", ...fields } = o;
    return { level, message: String(msg), fields, format: "logfmt" };
  }
  const m = t.match(/^(INFO|WARN|ERROR|DEBUG)\s+(.*)$/);
  return { level: m ? m[1].toLowerCase() : "info", message: m ? m[2] : t, fields: {}, format: "text" };
}

function makeEnv(branchName) {
  const b = BRANCHES.find((x) => x.name === branchName);
  const id = envId(REPO.id, b.name);
  const env = {
    id, repo: REPO.id, branch: b.name, status: "stopped", error: undefined,
    services: b.services.map((name) => ({ name, status: "stopped", port: PORTS[name], reason: "" })),
    resources: b.resources.map((r) => ({ ...r, status: "stopped" })),
    // fake-only state below
    branchDef: b, events: [], runs: [], tables: seedTables(), outbox: 312, busy: false,
  };
  envs.set(id, env);
  return env;
}

const pub = (env) => {
  const { branchDef, events, runs, tables, outbox, busy, ...rest } = env;
  return rest;
};

function emit(env, ev) {
  const full = { id: ++eventSeq, ts: Date.now(), ...ev };
  env.events.push(full);
  if (env.events.length > 5000) env.events.splice(0, env.events.length - 5000);
  if (full.runId) {
    const run = env.runs.find((r) => r.runId === full.runId);
    if (run) run.events.push(full);
  }
  const line = `id: ${full.id}\ndata: ${JSON.stringify(full)}\n\n`;
  for (const s of streams) if (s.env === env.id) s.res.write(line);
  return full;
}

async function startEnv(env) {
  if (env.status === "starting" || env.status === "ready") return;
  env.status = "starting";
  env.error = undefined;
  for (const r of env.resources) r.status = "starting";
  for (const s of env.services) {
    s.status = "starting";
    s.reason = "";
    emit(env, { type: "service", name: s.name, status: "starting" });
  }
  await wait(900);
  if (env.branchDef.fails) {
    env.status = "failed";
    env.error = env.branchDef.fails;
    for (const r of env.resources) r.status = "failed";
    return;
  }
  for (const r of env.resources) r.status = "ready";
  for (const s of env.services) {
    await wait(250);
    s.status = "ready";
    emit(env, { type: "service", name: s.name, status: "ready" });
    emit(env, { type: "log", service: s.name, raw: s.port ? `INFO  Listening on :${s.port} (env: verilizer, branch ${env.branch})` : `level=info msg="polling queue" queue=orders-queue wait_s=20`, ...parseLog(s.port ? `INFO  Listening on :${s.port} (env: verilizer, branch ${env.branch})` : `level=info msg="polling queue" queue=orders-queue wait_s=20`) });
  }
  env.status = "ready";
}

function stopEnv(env) {
  env.status = "stopped";
  for (const r of env.resources) r.status = "stopped";
  for (const s of env.services) {
    s.status = "stopped";
    emit(env, { type: "service", name: s.name, status: "stopped" });
  }
}

function tableView(t, limit = 100) {
  return { columns: t.columns.map(([name, type]) => ({ name, type })), pk: t.pk, rows: t.rows.slice(0, limit) };
}

/** Run one entry point's script; resolves `response` as soon as the service answers. */
function startRun(env, ep, req) {
  const runId = `run_${String(env.runs.length + 1).padStart(3, "0")}_${Date.now().toString(36).slice(-4)}`;
  const run = { runId, entrypoint: ep.id, state: "started", startedAt: Date.now(), finishedAt: undefined, request: req, response: undefined, events: [] };
  env.runs.push(run);
  let answer;
  const response = new Promise((r) => (answer = r));
  const has = (name) => env.resources.some((r) => r.name === name) || env.services.some((s) => s.name === name);
  const t = {
    wait,
    has,
    nextOutbox: () => env.outbox++,
    row: (table, id) => env.tables[table].rows.find((r) => r.id === id),
    log(service, raw) {
      if (!has(service)) return;
      emit(env, { type: "log", runId, service, raw, ...parseLog(raw) });
    },
    insert(table, row) {
      env.tables[table].rows.unshift(row);
      emit(env, { type: "db", runId, resource: "db.orders", table, op: "insert", pk: row.id, row, changed: Object.keys(row) });
    },
    update(table, id, patch) {
      const row = env.tables[table].rows.find((r) => r.id === id);
      if (!row) return;
      Object.assign(row, patch);
      emit(env, { type: "db", runId, resource: "db.orders", table, op: "update", pk: id, row: { ...row }, changed: Object.keys(patch) });
    },
    queue(resource, messageId, state, body, attributes) {
      if (!has(resource)) return;
      emit(env, { type: "queue", runId, resource, messageId, state, body, attributes: { MessageId: messageId, ...(attributes || {}) } });
    },
    stub(name, request, resp) {
      emit(env, { type: "stub", runId, name, request, response: resp });
    },
    respond(r) {
      run.response = r;
      answer(r);
    },
  };
  emit(env, { type: "run", runId, state: "started", entrypoint: ep.id });
  const done = (async () => {
    env.busy = true;
    try {
      await SCRIPTS[ep.id](t, req);
    } finally {
      answer(run.response);
      run.state = "finished";
      run.finishedAt = Date.now();
      emit(env, { type: "run", runId, state: "finished", entrypoint: ep.id });
      env.busy = false;
    }
  })();
  return { run, response, done };
}

function envEntrypoints(env) {
  return entrypoints()
    .filter((e) => env.branchDef.entrypoints.includes(e.id))
    .map((e) => ({ ...e, presets: presets[e.id] }));
}

async function runScenario(env, sc) {
  const steps = [];
  for (const st of sc.steps) {
    const ep = envEntrypoints(env).find((e) => e.id === st.entrypoint);
    if (!ep) {
      steps.push({ ok: false, detail: `Entry point ${st.entrypoint} isn't in this branch.` });
      continue;
    }
    const p = ep.presets.find((x) => x.name === st.preset) || ep.presets[0];
    const req = { entrypoint: ep.id, method: ep.method, path: ep.path, headers: p.headers || {}, body: st.body ?? p.body };
    const before = env.events.length;
    const { run, done } = startRun(env, ep, req);
    await done;
    const fails = [];
    const exp = st.expect || {};
    if (exp.status && run.response?.status !== exp.status) fails.push(`expected HTTP ${exp.status}, got ${run.response?.status ?? "no response"}`);
    // Expect keys as in CONTRACT.md item 11: status, db, queue, logs.
    const runEvents = env.events.slice(before);
    for (const q of exp.queue || []) {
      const n = runEvents.filter((e) => e.type === "queue" && e.resource === q.resource && e.state === (q.state || "arrived")).length;
      if (n !== (q.count ?? 1)) fails.push(`expected ${q.count ?? 1} ${q.state || "arrived"} on ${q.resource}, saw ${n}`);
    }
    for (const d of exp.db || []) {
      const t = env.tables[d.table];
      const n = t ? t.rows.filter((r) => Object.entries(d.where || {}).every(([k, v]) => r[k] === v)).length : 0;
      if (n !== (d.count ?? 1)) fails.push(`expected ${d.count ?? 1} ${d.table} row(s) where ${JSON.stringify(d.where)}, found ${n}`);
    }
    for (const l of exp.logs || []) {
      const hit = runEvents.some((e) => e.type === "log" && e.service === l.service && String(e.raw).includes(l.contains));
      if (!hit) fails.push(`no ${l.service} log line containing "${l.contains}"`);
    }
    const label = `${st.entrypoint}${run.response ? ` → ${run.response.status}` : ""}`;
    steps.push({ ok: !fails.length, detail: fails.length ? `${label}: ${fails.join("; ")}` : `${label}: as expected` });
  }
  return { pass: steps.every((s) => s.ok), steps };
}

// ---------- HTTP ----------
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".json": "application/json" };

const json = (res, status, data) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
};
const fail = (res, status, error) => json(res, status, { error });

async function readBody(req) {
  let s = "";
  for await (const c of req) s += c;
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

async function serveStatic(req, res, path) {
  const rel = normalize(decodeURIComponent(path)).replace(/^(\.\.[/\\])+/, "");
  const file = join(PUBLIC, rel === "/" ? "index.html" : rel);
  if (!file.startsWith(PUBLIC)) return fail(res, 403, "Not allowed.");
  try {
    const data = await readFile(file);
    res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream", "cache-control": "no-cache" });
    res.end(data);
  } catch {
    const data = await readFile(join(PUBLIC, "index.html"));
    res.writeHead(200, { "content-type": MIME[".html"] });
    res.end(data);
  }
}

const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, "(?<$1>[^/]+)")}$`), fn });

route("GET", "/api/repos", (q, res) => json(res, 200, [REPO]));
route("POST", "/api/repos", (q, res) => fail(res, 400, "The fake server only knows shop-orders."));
route("GET", "/api/repos/:repo/branches", ({ p }, res) =>
  p.repo !== REPO.id ? fail(res, 404, `No repo called ${p.repo}.`) : json(res, 200, BRANCHES.map(({ name, default: d, changed }) => ({ name, default: d, changed }))),
);
route("GET", "/api/envs", (q, res) => json(res, 200, [...envs.values()].map(pub)));
route("POST", "/api/envs", async ({ body }, res) => {
  if (!body || body.repo !== REPO.id) return fail(res, 404, "That repo isn't added to Verilizer yet.");
  if (!BRANCHES.some((b) => b.name === body.branch)) return fail(res, 404, `No branch called ${body.branch}.`);
  const env = envs.get(envId(body.repo, body.branch)) || makeEnv(body.branch);
  startEnv(env);
  json(res, 202, pub(env));
});
const withEnv = (fn) => async (q, res) => {
  const env = envs.get(q.p.env);
  if (!env) return fail(res, 404, "That environment doesn't exist. Start it from the branch menu.");
  return fn({ ...q, env }, res);
};
route("GET", "/api/envs/:env", withEnv(({ env }, res) => json(res, 200, pub(env))));
route("DELETE", "/api/envs/:env", withEnv(({ env }, res) => (stopEnv(env), json(res, 200, pub(env)))));
route("POST", "/api/envs/:env/reset", withEnv(async ({ env }, res) => {
  if (env.status !== "ready") return fail(res, 409, "Start the environment before you reset it.");
  env.tables = seedTables();
  env.runs = [];
  env.events = env.events.filter((e) => e.type !== "queue");
  json(res, 200, pub(env));
}));
route("GET", "/api/envs/:env/entrypoints", withEnv(({ env }, res) => json(res, 200, envEntrypoints(env))));
route("PUT", "/api/repos/:repo/entrypoints/:id/presets", ({ p, body }, res) => {
  if (!presets[p.id]) return fail(res, 404, `No entry point called ${p.id}.`);
  if (!body || !Array.isArray(body.presets)) return fail(res, 400, "Send {presets: [...]}.");
  presets[p.id] = body.presets;
  json(res, 200, { ok: true, presets: presets[p.id] });
});
route("POST", "/api/envs/:env/send", withEnv(async ({ env, body }, res) => {
  if (!body) return fail(res, 400, "The request body isn't valid JSON.");
  if (env.status !== "ready") return fail(res, 409, "The environment isn't running. Start it first.");
  const ep = envEntrypoints(env).find((e) => e.id === body.entrypoint);
  if (!ep) return fail(res, 404, `No entry point called ${body.entrypoint} in this branch.`);
  if (env.busy) return fail(res, 409, "A run is still going. Wait for it to finish.");
  const req = { entrypoint: ep.id, method: body.method || ep.method, path: body.path || ep.path, headers: body.headers || {}, body: body.body };
  const { run, response } = startRun(env, ep, req);
  const r = await response;
  json(res, 200, r ? { runId: run.runId, response: r } : { runId: run.runId });
}));
route("GET", "/api/envs/:env/runs", withEnv(({ env }, res) =>
  json(res, 200, env.runs.map(({ runId, entrypoint, state, startedAt, finishedAt }) => ({ runId, entrypoint, state, startedAt, finishedAt }))),
));
route("GET", "/api/envs/:env/runs/:runId", withEnv(({ env, p }, res) => {
  const run = env.runs.find((r) => r.runId === p.runId);
  return run ? json(res, 200, run) : fail(res, 404, "That run isn't kept any more.");
}));
route("GET", "/api/envs/:env/db/:resource/tables", withEnv(({ env, p }, res) =>
  env.resources.some((r) => r.name === p.resource) ? json(res, 200, Object.keys(env.tables)) : fail(res, 404, `No database called ${p.resource}.`),
));
route("GET", "/api/envs/:env/db/:resource/tables/:table", withEnv(({ env, p, url }, res) => {
  const t = env.tables[p.table];
  if (!t) return fail(res, 404, `No table called ${p.table}.`);
  json(res, 200, tableView(t, Number(url.searchParams.get("limit") || 100)));
}));
route("GET", "/api/envs/:env/queues/:resource", withEnv(({ env, p }, res) => {
  const history = env.events.filter((e) => e.type === "queue" && e.resource === p.resource);
  const states = new Map();
  for (const e of history) states.set(e.messageId, e.state);
  json(res, 200, { depth: [...states.values()].filter((s) => s === "arrived").length, history });
}));
route("GET", "/api/envs/:env/logs", withEnv(({ env, url }, res) => {
  const svc = url.searchParams.get("service");
  const limit = Number(url.searchParams.get("limit") || 200);
  json(res, 200, env.events.filter((e) => e.type === "log" && (!svc || e.service === svc)).slice(-limit));
}));
route("GET", "/api/repos/:repo/scenarios", (q, res) => json(res, 200, SCENARIOS));
route("POST", "/api/envs/:env/scenarios/:name/run", withEnv(async ({ env, p }, res) => {
  const sc = SCENARIOS.find((s) => s.name === p.name);
  if (!sc) return fail(res, 404, `No scenario called ${p.name}.`);
  if (env.status !== "ready") return fail(res, 409, "The environment isn't running. Start it first.");
  if (env.busy) return fail(res, 409, "A run is still going. Wait for it to finish.");
  json(res, 200, await runScenario(env, sc));
}));
route("GET", "/api/envs/:env/events", withEnv(({ env, req }, res) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
  res.write("retry: 1000\n\n");
  const last = Number(req.headers["last-event-id"]);
  if (Number.isFinite(last)) for (const e of env.events) if (e.id > last) res.write(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`);
  const s = { env: env.id, res };
  streams.add(s);
  const ping = setInterval(() => res.write(": ping\n\n"), 15000);
  req.on("close", () => {
    clearInterval(ping);
    streams.delete(s);
  });
}));
// Wizualizer runs (fake: two runs on feat/order-refunds, none elsewhere; the page is a stand-in for Wizualizer's own).
const WIZ_T0 = Date.now() - 26 * 60000;
const wizTest = (id, outcome, lines, message) => ({ id, file: "orders/tests/test_verilizer_refunds.py", outcome, html: `${id.replace(/[^\w.-]+/g, "_")}.html`, focus: "orders/refunds.py:12", lines, ...(message ? { message } : {}) });
const WIZ_RUNS = [
  {
    id: "w2", repo: "shop-orders", branch: "feat/order-refunds", base: "main", head: "8f2k41c", state: "finished", startedAt: WIZ_T0 + 20 * 60000, finishedAt: WIZ_T0 + 21 * 60000,
    changedFiles: ["orders/refunds.py", "orders/routes.py", "billing/ledger.py"], testFiles: ["orders/tests/test_verilizer_refunds.py"],
    tests: [
      wizTest("tests/test_verilizer_refunds.py::test_full_refund", "passed", { "orders/refunds.py": { 12: "ran", 13: "ran", 14: "ran" } }),
      wizTest("tests/test_verilizer_refunds.py::test_partial_refund", "passed", { "orders/refunds.py": { 12: "ran", 15: "ran", 16: "ran" } }),
      wizTest("tests/test_verilizer_refunds.py::test_refund_twice_is_refused", "failed", { "orders/refunds.py": { 12: "ran", 17: "not_run" } }, "AssertionError: expected 409, got 202"),
    ],
    summary: { tests: 3, passed: 2, failed: 1, changedLines: { ran: 7, notRun: 2, measured: 9 } },
  },
  {
    id: "w1", repo: "shop-orders", branch: "feat/order-refunds", base: "main", head: "77ab0e2", state: "finished", startedAt: WIZ_T0, finishedAt: WIZ_T0 + 60000,
    changedFiles: ["orders/refunds.py"], testFiles: ["orders/tests/test_verilizer_refunds.py"],
    tests: [wizTest("tests/test_verilizer_refunds.py::test_full_refund", "passed", { "orders/refunds.py": { 12: "ran", 13: "ran" } })],
    summary: { tests: 1, passed: 1, failed: 0, changedLines: { ran: 2, notRun: 4, measured: 6 } },
  },
];
route("GET", "/api/repos/:repo/wizualizer/runs", ({ url }, res) =>
  json(res, 200, WIZ_RUNS.filter((r) => r.branch === url.searchParams.get("branch")).map((r) => ({ ...r, tests: r.tests.map(({ lines, ...t }) => t) }))));
route("GET", "/api/repos/:repo/wizualizer/runs/:run", ({ p }, res) => {
  const r = WIZ_RUNS.find((x) => x.id === p.run);
  return r ? json(res, 200, r) : fail(res, 404, `There is no Wizualizer run ${p.run}.`);
});
route("GET", "/api/repos/:repo/wizualizer/runs/:run/pages/:page", ({ p }, res) => {
  const t = WIZ_RUNS.find((x) => x.id === p.run)?.tests.find((x) => x.html === p.page);
  if (!t) return fail(res, 404, "No such page.");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'" });
  res.end(`<!doctype html><meta charset="utf-8"><title>wiz</title><style>body{font:14px system-ui;margin:0;padding:24px;background:#fbfaf7;color:#222}</style><h1>Wizualizer viewer</h1><p id="t">${t.id}</p><p>Function under test: ${t.focus}</p>`);
});
route("POST", "/__fake/drop", (q, res) => {
  const n = streams.size;
  for (const s of streams) s.res.destroy();
  streams.clear();
  json(res, 200, { dropped: n });
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
  try {
    if (r) {
      const body = ["POST", "PUT"].includes(req.method) ? await readBody(req) : undefined;
      const p = Object.fromEntries(Object.entries(url.pathname.match(r.re).groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]));
      return await r.fn({ req, url, p, body }, res);
    }
    if (url.pathname.startsWith("/api/")) return fail(res, 404, "No such API route.");
    if (req.method !== "GET") return fail(res, 405, "Not allowed.");
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) fail(res, 500, "The fake server hit a bug.");
  }
});

// Start with the mock-up's branch already up so the screen has something to show.
const first = makeEnv("feat/order-refunds");
startEnv(first);

server.listen(PORT, "127.0.0.1", () => console.log(`fake Verilizer server on http://127.0.0.1:${PORT} (speed ${SPEED})`));
