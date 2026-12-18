// Thin HTTP test: repos, branches, config, presets and scenarios on a temp copy of the sample repo (no Docker).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApi } from '../../src/adapters/http/api.js';
import { Verilizer } from '../../src/app/verilizer.js';
import { Docker } from '../../src/adapters/docker.js';

const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../examples');
let server: Server;
let base = '';
let tmp = '';
let repoDir = '';

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verilizer-api-'));
  repoDir = path.join(tmp, 'shop');
  execFileSync('sh', [path.join(examples, 'make-shop-repo.sh'), repoDir]);
  const verilizer = new Verilizer({
    docker: new Docker({ unconfined: false }), home: path.join(tmp, 'home'), edgeScript: '', flociImage: '', edgeImage: '', shimDir: null,
    startShim: async () => {}, secrets: () => undefined,
  }, async () => {});
  fs.mkdirSync(path.join(tmp, 'web'));
  fs.writeFileSync(path.join(tmp, 'web', 'index.html'), '<h1>screen</h1>');
  server = createApi(verilizer, path.join(tmp, 'web'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const call = async (method: string, p: string, body?: unknown) => {
  const r = await fetch(base + p, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};

test('repos and branches', async () => {
  assert.deepEqual((await call('GET', '/api/repos')).body, []);
  const add = await call('POST', '/api/repos', { path: repoDir });
  assert.deepEqual(add.body, { id: 'shop', name: 'shop', path: repoDir });
  assert.equal((await call('POST', '/api/repos', { path: repoDir })).body.id, 'shop', 'adding twice returns the same repo');
  const br = await call('GET', '/api/repos/shop/branches');
  assert.deepEqual(br.body, [{ name: 'feature/gift-note', default: false, changed: 1 }, { name: 'main', default: true, changed: 0 }]);
  const bad = await call('POST', '/api/repos', { path: path.join(tmp, 'nope') });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /does not exist/);
});

test('config: read, validate, refuse a broken save', async () => {
  const c = await call('GET', '/api/repos/shop/config');
  assert.equal(c.body.ok, true);
  assert.match(c.body.yaml, /orders-api/);
  const v = await call('POST', '/api/repos/shop/config/validate', { yaml: 'version: 2\nservices: {}\n' });
  assert.deepEqual(v.body, { ok: false, errors: ['version must be 1.', 'services must list at least one service.'] });
  const put = await call('PUT', '/api/repos/shop/config', { yaml: 'version: 1\n' });
  assert.equal(put.status, 400);
  assert.match(fs.readFileSync(path.join(repoDir, 'verilizer.yaml'), 'utf8'), /orders-api/, 'file unchanged');
});

test('presets are saved back into verilizer.yaml, comments kept', async () => {
  fs.writeFileSync(path.join(repoDir, 'verilizer.yaml'), '# my comment\n' + fs.readFileSync(path.join(repoDir, 'verilizer.yaml'), 'utf8'));
  const r = await call('PUT', '/api/repos/shop/entrypoints/create-order/presets', [{ name: 'Big order', headers: {}, body: { sku: 'B', qty: 9 } }]);
  assert.equal(r.status, 200);
  const text = fs.readFileSync(path.join(repoDir, 'verilizer.yaml'), 'utf8');
  assert.match(text, /^# my comment/);
  assert.match(text, /Big order/);
  assert.doesNotMatch(text, /Simple order/);
  assert.equal((await call('PUT', '/api/repos/shop/entrypoints/nope/presets', [])).status, 404);
});

test('scenarios: list, save, refuse bad ones', async () => {
  const list = await call('GET', '/api/repos/shop/scenarios');
  assert.equal(list.body[0].name, 'place-and-ship');
  assert.equal(list.body[0].steps[0].entrypoint, 'create-order');
  const saved = await call('PUT', '/api/repos/shop/scenarios/just-get', { steps: [{ entrypoint: 'get-order', expect: { status: 200 } }] });
  assert.equal(saved.status, 200);
  assert.ok(fs.existsSync(path.join(repoDir, '.verilizer/scenarios/just-get.yaml')));
  assert.equal((await call('PUT', '/api/repos/shop/scenarios/x', { steps: [{ entrypoint: 'a', expect: { rows: 1 } }] })).status, 400);
  assert.equal((await call('PUT', '/api/repos/shop/scenarios/..%2Fescape', { steps: [{ entrypoint: 'a' }] })).status, 400);
});

test('envs: unknown ones are a plain 404; bad JSON a plain 400; static screen served', async () => {
  const e = await call('GET', '/api/envs/nope');
  assert.deepEqual(e, { status: 404, body: { error: 'There is no environment nope.' } });
  const r = await fetch(base + '/api/repos', { method: 'POST', body: '{bad' });
  assert.deepEqual(await r.json(), { error: 'The request body is not valid JSON.' });
  assert.equal((await call('POST', '/api/envs', { repo: 'shop', branch: 'no-such' })).status, 404);
  assert.equal(await (await fetch(base + '/')).text(), '<h1>screen</h1>');
  assert.equal((await fetch(base + '/../../etc/passwd')).status, 200, 'path tricks fall back to index.html, never outside web/');
  assert.equal(await (await fetch(base + '/%2e%2e/%2e%2e/etc/passwd')).text().then((t) => t.includes('root:')), false);
});
