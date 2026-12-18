// HTTP API (docs/CONTRACT.md), Server-Sent Events and the static screen from web/.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { Verilizer } from '../../app/verilizer.js';
import { UserError } from '../../app/environment.js';
import type { Stored } from '../../domain/events.js';
import type { Wizualizer } from '../../app/wizualizer.js';

type Params = Record<string, string>;
type Handler = (p: Params, body: any, q: URLSearchParams, req: http.IncomingMessage, res: http.ServerResponse) => Promise<unknown> | unknown;
interface Route { method: string; re: RegExp; keys: string[]; fn: Handler }

const NO_BODY = Symbol('handled');
const MAX_BODY = 5 * 1024 * 1024;

export function createApi(verilizer: Verilizer, webDir: string | null, wiz?: Wizualizer): http.Server {
  const routes: Route[] = [];
  const on = (method: string, pattern: string, fn: Handler) => {
    const keys: string[] = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
    routes.push({ method, re, keys, fn });
  };
  const intParam = (q: URLSearchParams, k: string, dflt: number) => {
    const v = q.get(k);
    return v && /^\d+$/.test(v) ? Number(v) : dflt;
  };

  on('GET', '/api/health', () => ({ ok: true }));
  on('GET', '/api/repos', () => verilizer.listRepos());
  on('POST', '/api/repos', (_, b) => verilizer.addRepo(b?.path));
  on('GET', '/api/repos/:repo/branches', (p) => verilizer.branches(p.repo));
  on('GET', '/api/repos/:repo/config', (p) => verilizer.getConfig(p.repo));
  on('PUT', '/api/repos/:repo/config', (p, b) => verilizer.putConfig(p.repo, b?.yaml));
  on('POST', '/api/repos/:repo/config/validate', (p, b) => { verilizer.repo(p.repo); return verilizer.validate(b?.yaml); });
  on('PUT', '/api/repos/:repo/entrypoints/:id/presets', (p, b) => verilizer.putPresets(p.repo, p.id, Array.isArray(b) ? b : b?.presets));
  on('GET', '/api/repos/:repo/scenarios', (p) => verilizer.listScenarios(p.repo));
  on('PUT', '/api/repos/:repo/scenarios/:name', (p, b) => verilizer.putScenario(p.repo, p.name, b));

  if (wiz) {
    // Wizualizer runs: temporary tests per branch (kept in Verilizer's home, never in the repo) and their recordings.
    on('GET', '/api/repos/:repo/wizualizer/tests', (p, _, q) => wiz.listTests(p.repo, q.get('branch')));
    on('PUT', '/api/repos/:repo/wizualizer/tests', (p, b) => wiz.putTest(p.repo, b));
    on('DELETE', '/api/repos/:repo/wizualizer/tests', (p, _, q) => wiz.deleteTest(p.repo, q.get('branch'), q.get('path')));
    on('GET', '/api/repos/:repo/wizualizer/runs', (p, _, q) => wiz.listRuns(p.repo, q.get('branch')));
    on('POST', '/api/repos/:repo/wizualizer/runs', async (p, b, __, ___, res) => { const r = await wiz.startRun(p.repo, b); res.statusCode = 202; return r; });
    on('GET', '/api/repos/:repo/wizualizer/runs/:run', (p) => wiz.getRun(p.repo, p.run));
    on('GET', '/api/repos/:repo/wizualizer/runs/:run/pages/:page', (p, _, __, req, res) => {
      const file = wiz.pageFile(p.repo, p.run, p.page);
      // Wizualizer's page is self-contained; the sandbox keeps its scripts away from this origin and the API.
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:",
      });
      if (req.method === 'HEAD') res.end(); else fs.createReadStream(file).pipe(res);
      return NO_BODY;
    });
  }

  on('GET', '/api/envs', () => verilizer.listEnvs());
  on('POST', '/api/envs', async (_, b, __, ___, res) => { const env = await verilizer.startEnv(b?.repo, b?.branch); res.statusCode = 202; return env.view(); });
  on('GET', '/api/envs/:env', (p) => verilizer.env(p.env).view());
  on('DELETE', '/api/envs/:env', async (p) => { await verilizer.deleteEnv(p.env); return { ok: true }; });
  on('POST', '/api/envs/:env/reset', async (p) => { const env = verilizer.env(p.env); await env.reset(); return env.view(); });
  on('GET', '/api/envs/:env/entrypoints', (p) => verilizer.env(p.env).entrypoints().map((e) => {
    const out: Record<string, unknown> = { id: e.id, kind: e.kind };
    for (const k of ['service', 'queue', 'topic', 'bucket', 'key', 'schedule', 'method', 'path', 'source'] as const) if (e[k] !== undefined) out[k] = e[k];
    out.presets = e.presets.map((x) => ({ name: x.name, headers: x.headers ?? {}, body: x.body ?? null }));
    return out;
  }));
  on('POST', '/api/envs/:env/send', (p, b) => {
    if (!b || typeof b.entrypoint !== 'string') throw new UserError(400, 'Give entrypoint (an entry point id).');
    return verilizer.env(p.env).send(b);
  });
  on('GET', '/api/envs/:env/runs', (p) => verilizer.env(p.env).runList());
  on('GET', '/api/envs/:env/runs/:runId', (p) => {
    const r = verilizer.env(p.env).runView(p.runId);
    if (!r) throw new UserError(404, `There is no run ${p.runId}.`);
    return r;
  });
  on('GET', '/api/envs/:env/db/:resource/tables', (p) => verilizer.env(p.env).db(p.resource).tables());
  on('GET', '/api/envs/:env/db/:resource/tables/:table', async (p, _, q) => {
    const t = await verilizer.env(p.env).db(p.resource).rows(p.table, intParam(q, 'limit', 100));
    if (!t) throw new UserError(404, `Database ${p.resource} has no table ${p.table}.`);
    return t;
  });
  on('GET', '/api/envs/:env/queues/:resource', (p) => verilizer.env(p.env).queue(p.resource));
  on('GET', '/api/envs/:env/logs', (p, _, q) => verilizer.env(p.env).logs(q.get('service') || undefined, intParam(q, 'limit', 200), intParam(q, 'before', 0) || undefined));
  on('POST', '/api/envs/:env/scenarios/:name/run', (p) => verilizer.runScenario(p.env, p.name));
  on('GET', '/api/envs/:env/events', (p, _, q, req, res) => {
    const env = verilizer.env(p.env);
    const last = Number(req.headers['last-event-id'] ?? q.get('lastEventId') ?? 0) || 0;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 2000\n\n');
    const send = (e: Stored) => res.write(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`);
    for (const e of env.events.since(last)) send(e);
    const off = env.events.subscribe(send);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { off(); clearInterval(ping); });
    return NO_BODY;
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith('/api/')) return serveStatic(webDir, url.pathname, req, res);
    const route = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
    if (!route) {
      const known = routes.some((r) => r.re.test(url.pathname));
      return json(res, known ? 405 : 404, { error: known ? `${req.method} is not allowed on ${url.pathname}.` : `There is no API at ${url.pathname}.` });
    }
    const m = route.re.exec(url.pathname)!;
    const params: Params = {};
    route.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    try {
      const body = await readJson(req);
      const out = await route.fn(params, body, url.searchParams, req, res);
      if (out !== NO_BODY) json(res, res.statusCode && res.statusCode !== 200 ? res.statusCode : 200, out);
    } catch (e) {
      if (e instanceof UserError) return json(res, e.status, { error: e.message });
      if (e instanceof BadJson) return json(res, 400, { error: e.message });
      json(res, 500, { error: `Something went wrong: ${(e as Error).message}` });
    }
  });
  return server;
}

class BadJson extends Error {}

function readJson(req: http.IncomingMessage): Promise<any> {
  if (req.method === 'GET' || req.method === 'DELETE' || req.method === 'HEAD') return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new BadJson('The request body is larger than 5 MB.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve(undefined);
      try { resolve(JSON.parse(text)); } catch { reject(new BadJson('The request body is not valid JSON.')); }
    });
    req.on('error', reject);
  });
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) { res.end(); return; }
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json',
};

function serveStatic(webDir: string | null, pathname: string, req: http.IncomingMessage, res: http.ServerResponse): void {
  if (!webDir || (req.method !== 'GET' && req.method !== 'HEAD')) return json(res, 404, { error: 'The screen (web/) has no build here yet.' });
  const rel = decodeURIComponent(pathname).replace(/^\/+/, '') || 'index.html';
  let file = path.resolve(webDir, rel);
  if (!file.startsWith(webDir + path.sep) && file !== webDir) return json(res, 403, { error: 'Not allowed.' });
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    const index = path.join(fs.existsSync(file) ? file : webDir, 'index.html');
    if (!fs.existsSync(index)) return json(res, 404, { error: `Not found: ${pathname}` });
    file = index;
  }
  // web/build.mjs puts assets under a-<content hash>/, so they never change; index.html always revalidates.
  const versioned = /^a-[0-9a-f]{10}\//.test(rel) && path.basename(file) !== 'index.html';
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache' });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(file).pipe(res);
}
