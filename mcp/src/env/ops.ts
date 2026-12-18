import { resolve } from "node:path";
import type { VerilizerApi } from "../api/client.js";
import type { Branch, DbTable, EntryPoint, Env, QueueView, Repo, Run, ScenarioRun, SendResult, VerilizerEvent } from "./types.js";

// What the API-backed tools do. Each returns a small object an agent can read: no full dumps.

const enc = encodeURIComponent;
const MAX_TEXT = 300;

export function clip(v: unknown, max = MAX_TEXT): unknown {
  if (v === undefined || v === null) return v;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  if (s.length <= max) return v;
  return `${s.slice(0, max)}… (${s.length - max} more chars)`;
}

export interface EnvRef { env?: string; repo?: string; branch?: string }

export async function findRepo(api: VerilizerApi, repo: string, register = false): Promise<Repo> {
  const repos = await api.get<Repo[]>("/api/repos");
  const abs = resolve(repo);
  const hit = repos.find((r) => r.id === repo || r.path === abs || r.path === repo || r.name === repo);
  if (hit) return hit;
  if (!register) throw new Error(`The Verilizer server does not know the repo "${repo}". Start an env for it with env_start (that registers it).`);
  return api.post<Repo>("/api/repos", { path: abs });
}

async function defaultBranch(api: VerilizerApi, repo: Repo): Promise<string> {
  const branches = await api.get<Branch[]>(`/api/repos/${enc(repo.id)}/branches`);
  const d = branches.find((b) => b.default) ?? branches[0];
  if (!d) throw new Error(`The repo ${repo.name} has no branches.`);
  return d.name;
}

/** Finds an env by id, or by repo + branch (contract: "An env is found by repo + branch in GET /api/envs"). */
export async function resolveEnv(api: VerilizerApi, ref: EnvRef): Promise<Env> {
  if (ref.env) return api.get<Env>(`/api/envs/${enc(ref.env)}`);
  if (!ref.repo) throw new Error("Say which env: pass env (its id) or repo (path or id) plus branch.");
  const repo = await findRepo(api, ref.repo);
  const envs = (await api.get<Env[]>("/api/envs")).filter((e) => e.repo === repo.id && e.status !== "stopped");
  const match = ref.branch ? envs.filter((e) => e.branch === ref.branch) : envs;
  if (match.length === 1) return match[0];
  if (match.length === 0) throw new Error(`No running env for ${repo.name}${ref.branch ? ` on branch ${ref.branch}` : ""}. Start one with env_start.`);
  throw new Error(`${repo.name} has envs on several branches (${match.map((e) => e.branch).join(", ")}). Pass branch.`);
}

export function summariseEnv(e: Env) {
  return {
    env: e.id, repo: e.repo, branch: e.branch, status: e.status, ...(e.error ? { error: e.error } : {}),
    services: e.services.map((s) => ({ name: s.name, status: s.status, ...(s.port ? { port: s.port } : {}), ...(s.reason ? { reason: clip(s.reason, 200) } : {}) })),
    resources: e.resources.map((r) => `${r.name} (${r.type}) ${r.status}`),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function envStart(api: VerilizerApi, args: { repo: string; branch?: string; wait?: boolean; timeoutSec?: number; pollMs?: number }) {
  const repo = await findRepo(api, args.repo, true);
  const branch = args.branch ?? (await defaultBranch(api, repo));
  const before = (await api.get<Env[]>("/api/envs")).find((e) => e.repo === repo.id && e.branch === branch && (e.status === "ready" || e.status === "starting"));
  let env = await api.post<Env>("/api/envs", { repo: repo.id, branch });
  if (args.wait !== false) {
    const deadline = Date.now() + (args.timeoutSec ?? 300) * 1000;
    while (env.status === "starting" && Date.now() < deadline) {
      await sleep(args.pollMs ?? 2000);
      env = await api.get<Env>(`/api/envs/${enc(env.id)}`);
    }
  }
  const out = summariseEnv(env);
  const hint = env.status === "starting" ? "Still starting; check again with env_status."
    : env.status === "failed" ? "Start failed; read_logs for the failing service shows why."
    : before ? "It was already running, so it does not have verilizer.yaml changes made since it started. env_stop, then env_start, to apply them."
    : env.services.some((s) => s.status === "failed") ? "A service failed after it started; read_logs for it shows why."
    : undefined;
  return hint ? { ...out, hint } : out;
}

export async function envStatus(api: VerilizerApi, ref: EnvRef) {
  if (!ref.env && !ref.repo) {
    const envs = await api.get<Env[]>("/api/envs");
    return { envs: envs.map((e) => ({ env: e.id, repo: e.repo, branch: e.branch, status: e.status })) };
  }
  return summariseEnv(await resolveEnv(api, ref));
}

export async function envStop(api: VerilizerApi, ref: EnvRef) {
  const env = await resolveEnv(api, ref);
  await api.del(`/api/envs/${enc(env.id)}`);
  return { env: env.id, stopped: true };
}

export async function envReset(api: VerilizerApi, ref: EnvRef) {
  const env = await resolveEnv(api, ref);
  await api.post(`/api/envs/${enc(env.id)}/reset`);
  return { env: env.id, reset: true, note: "Resources are back to their seed; queues and history are cleared." };
}

export async function listEntrypoints(api: VerilizerApi, ref: EnvRef) {
  const env = await resolveEnv(api, ref);
  const eps = await api.get<EntryPoint[]>(`/api/envs/${enc(env.id)}/entrypoints`);
  return {
    env: env.id,
    entrypoints: eps.map((e) => ({
      id: e.id, kind: e.kind,
      target: e.kind === "http" ? `${e.method} ${e.path} on ${e.service}` : e.queue ?? e.topic ?? e.service,
      presets: e.presets.map((p) => ({ name: p.name, body: clip(p.body, 200) })),
    })),
  };
}

export async function send(api: VerilizerApi, args: EnvRef & { entrypoint: string; preset?: string; headers?: Record<string, string>; body?: unknown; method?: string; path?: string; settleMs?: number }) {
  const env = await resolveEnv(api, args);
  let headers = args.headers;
  let body = args.body;
  if (args.preset) {
    const eps = await api.get<EntryPoint[]>(`/api/envs/${enc(env.id)}/entrypoints`);
    const ep = eps.find((e) => e.id === args.entrypoint);
    if (!ep) throw new Error(`Entry point "${args.entrypoint}" does not exist. list_entrypoints shows the ids.`);
    const p = ep.presets.find((x) => x.name === args.preset);
    if (!p) throw new Error(`Entry point "${args.entrypoint}" has no preset "${args.preset}". It has: ${ep.presets.map((x) => x.name).join(", ") || "none"}.`);
    headers = { ...(p.headers ?? {}), ...(headers ?? {}) };
    body = body === undefined ? p.body : body;
  }
  const req: Record<string, unknown> = { entrypoint: args.entrypoint };
  if (headers) req.headers = headers;
  if (body !== undefined) req.body = body;
  if (args.method) req.method = args.method;
  if (args.path) req.path = args.path;
  const result = await api.post<SendResult>(`/api/envs/${enc(env.id)}/send`, req);
  // Let the services react (queues, db writes), then summarise what the run caused.
  let run: Run | undefined;
  const deadline = Date.now() + (args.settleMs ?? 3000);
  do {
    run = await api.get<Run>(`/api/envs/${enc(env.id)}/runs/${enc(result.runId)}`).catch(() => undefined);
    if (!run || run.state === "finished") break;
    await sleep(300);
  } while (Date.now() < deadline);
  return {
    runId: result.runId,
    ...(result.response ? { response: { status: result.response.status, ms: result.response.ms, body: clip(result.response.body, 1500) } } : {}),
    ...(run ? { run: summariseRun(run) } : {}),
  };
}

export function summariseRun(run: Run) {
  const ev = run.events ?? [];
  const count: Record<string, number> = {};
  for (const e of ev) count[e.type] = (count[e.type] ?? 0) + 1;
  const logs = ev.filter((e) => e.type === "log");
  const notable = logs.filter((e) => /^(error|err|fatal|warn|warning)$/i.test(String(e.level)));
  return {
    state: run.state,
    ...(run.startedAt && run.finishedAt ? { ms: run.finishedAt - run.startedAt } : {}),
    eventCounts: count,
    db: ev.filter((e) => e.type === "db").slice(0, 10).map((e) => `${e.op} ${e.resource}.${e.table} pk=${JSON.stringify(e.pk)}${Array.isArray(e.changed) && e.changed.length ? ` changed=${(e.changed as string[]).join(",")}` : ""}`),
    queues: ev.filter((e) => e.type === "queue").slice(0, 10).map((e) => `${e.state} ${e.resource} ${clip(e.body, 120)}`),
    stubs: ev.filter((e) => e.type === "stub").slice(0, 5).map((e) => ({ name: e.name, request: clip(e.request, 150), response: clip(e.response, 150) })),
    errorsAndWarnings: notable.slice(0, 10).map(logLine),
    lastLogs: logs.slice(-5).map(logLine),
  };
}

function logLine(e: VerilizerEvent): string {
  const fields = e.fields && typeof e.fields === "object" && Object.keys(e.fields as object).length ? ` ${JSON.stringify(e.fields)}` : "";
  const ts = typeof e.ts === "number" ? new Date(e.ts).toISOString().slice(11, 23) + " " : "";
  return String(clip(`${ts}${e.service ?? "?"} ${String(e.level ?? "info").toUpperCase()} ${e.message ?? e.raw ?? ""}${fields}`, MAX_TEXT));
}

export async function readLogs(api: VerilizerApi, args: EnvRef & { service?: string; limit?: number; level?: string; contains?: string; before?: string }) {
  const env = await resolveEnv(api, args);
  const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
  const q = new URLSearchParams();
  if (args.service) q.set("service", args.service);
  // Fetch more than asked when filtering client-side, still bounded.
  q.set("limit", String(args.level || args.contains ? 1000 : limit));
  if (args.before) q.set("before", args.before);
  const raw = await api.get<VerilizerEvent[] | { logs: VerilizerEvent[] }>(`/api/envs/${enc(env.id)}/logs?${q}`);
  let logs = Array.isArray(raw) ? raw : raw?.logs ?? [];
  if (args.level) {
    const order = ["debug", "info", "warn", "error"];
    const min = order.indexOf(args.level.toLowerCase().replace("warning", "warn"));
    logs = logs.filter((l) => order.indexOf(String(l.level ?? "info").toLowerCase().replace("warning", "warn").replace("fatal", "error")) >= min);
  }
  if (args.contains) logs = logs.filter((l) => `${l.message ?? ""} ${l.raw ?? ""}`.toLowerCase().includes(args.contains!.toLowerCase()));
  const shown = logs.slice(-limit);
  return {
    env: env.id, shown: shown.length, matched: logs.length, ...(args.level || args.contains ? { searched: "last 1000 lines" } : {}),
    lines: shown.map(logLine), ...(shown[0]?.id !== undefined ? { olderThan: shown[0].id } : {}),
  };
}

export async function dbRows(api: VerilizerApi, args: EnvRef & { resource: string; table?: string; limit?: number; where?: Record<string, unknown> }) {
  const env = await resolveEnv(api, args);
  const base = `/api/envs/${enc(env.id)}/db/${enc(args.resource)}/tables`;
  if (!args.table) {
    const tables = await api.get<Array<string | { name: string; rows?: number }>>(base);
    return { env: env.id, resource: args.resource, tables: tables.map((t) => (typeof t === "string" ? t : t.rows !== undefined ? `${t.name} (${t.rows} rows)` : t.name)) };
  }
  const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
  const t = await api.get<DbTable>(`${base}/${enc(args.table)}?limit=${args.where ? Math.min(limit * 10, 1000) : limit}`);
  let rows = t.rows;
  if (args.where) rows = rows.filter((r) => Object.entries(args.where!).every(([k, v]) => String(r[k]) === String(v)));
  const shown = rows.slice(0, limit);
  return {
    env: env.id, table: args.table,
    columns: t.columns.map((c) => `${c.name} ${c.type}`), pk: t.pk,
    rows: shown.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, clip(v, 200)]))),
    shown: shown.length, ...(rows.length > shown.length ? { more: `${rows.length - shown.length} more rows matched; raise limit (max 100) or add where.` } : {}),
  };
}

export async function queueHistory(api: VerilizerApi, args: EnvRef & { resource: string; limit?: number }) {
  const env = await resolveEnv(api, args);
  const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
  const q = await api.get<QueueView>(`/api/envs/${enc(env.id)}/queues/${enc(args.resource)}`);
  const hist = q.history.slice(-limit);
  return {
    env: env.id, resource: args.resource, depth: q.depth, total: q.history.length,
    events: hist.map((e) => ({ ts: e.ts, state: e.state, messageId: e.messageId, body: clip(e.body, 500) })),
  };
}

export async function runScenario(api: VerilizerApi, args: EnvRef & { name: string }) {
  const env = await resolveEnv(api, args);
  const r = await api.post<ScenarioRun>(`/api/envs/${enc(env.id)}/scenarios/${enc(args.name)}/run`);
  return {
    env: env.id, scenario: args.name, pass: r.pass,
    steps: r.steps.map((s, i) => ({ step: i + 1, ok: s.ok, ...(s.detail ? { detail: clip(s.detail, 400) } : {}) })),
  };
}
