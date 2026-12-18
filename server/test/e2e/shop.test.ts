// End to end on real Docker + floci with examples/shop: start envs for two branches, send an http request and an
// SQS message, and check the db / queue / log / stub events arrive over SSE, tied to the run that caused them.
// Needs Docker. On hosts that cannot load AppArmor profiles run it with VERILIZER_APPARMOR_SHIM=1.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { startServer, settingsFromEnv } from '../../src/main.js';

const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../examples');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
let tmp = '';
const log = (...a: unknown[]) => console.log('[e2e]', ...a);

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verilizer-e2e-'));
  execFileSync('sh', [path.join(examples, 'make-shop-repo.sh'), path.join(tmp, 'shop')]);
  app = await startServer({ ...settingsFromEnv(), port: 0, host: '127.0.0.1', home: path.join(tmp, 'home'), webDir: null });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

after(async () => {
  await app?.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function call(method: string, p: string, body?: unknown) {
  const r = await fetch(base + p, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

async function waitReady(envId: string) {
  const t0 = Date.now();
  for (;;) {
    const env = (await call('GET', `/api/envs/${encodeURIComponent(envId)}`)).body;
    if (env.status === 'ready') { log(`${envId} ready in ${((Date.now() - t0) / 1000).toFixed(1)} s`); return env; }
    if (env.status !== 'starting') throw new Error(`${envId} is ${env.status}: ${env.error}`);
    if (Date.now() - t0 > 600000) throw new Error(`${envId} not ready after 10 minutes`);
    await sleep(500);
  }
}

/** Collects SSE events of an env; returns a handle to wait for matches. */
function sse(envId: string, lastEventId?: number) {
  const events: any[] = [];
  const ids: number[] = [];
  const ac = new AbortController();
  const done = (async () => {
    const r = await fetch(`${base}/api/envs/${encodeURIComponent(envId)}/events`, { signal: ac.signal, headers: lastEventId ? { 'last-event-id': String(lastEventId) } : {} });
    const reader = r.body!.getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += Buffer.from(value).toString('utf8');
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const id = /^id: (\d+)$/m.exec(block);
        const data = /^data: (.*)$/m.exec(block);
        if (id && data) { ids.push(Number(id[1])); events.push(JSON.parse(data[1])); }
      }
    }
  })().catch(() => {});
  return {
    events, ids,
    async waitFor(label: string, pred: (e: any) => boolean, timeoutMs = 30000) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        const hit = events.find(pred);
        if (hit) return hit;
        if (Date.now() > end) throw new Error(`no ${label} event within ${timeoutMs / 1000} s; saw types ${[...new Set(events.map((e) => e.type))].join(', ')}`);
        await sleep(50);
      }
    },
    close() { ac.abort(); return done; },
  };
}

test('shop: two branch envs, live events, reset, scenario, delete', { timeout: 900000 }, async () => {
  assert.equal((await call('POST', '/api/repos', { path: path.join(tmp, 'shop') })).body.id, 'shop');

  // --- start main (no diff: all services) and the gift-note branch (only orders-api) at the same time
  const startMain = await call('POST', '/api/envs', { repo: 'shop', branch: 'main' });
  assert.equal(startMain.status, 202);
  const main = await waitReady('shop--main');
  const startGift = await call('POST', '/api/envs', { repo: 'shop', branch: 'feature/gift-note' });
  assert.equal(startGift.status, 202);
  const gift = await waitReady('shop--feature-gift-note');
  assert.deepEqual(main.services.map((s: any) => [s.name, s.status]), [['orders-api', 'ready'], ['fulfillment', 'ready']]);
  assert.deepEqual(gift.services.map((s: any) => [s.name, s.status]), [['orders-api', 'ready'], ['fulfillment', 'skipped']]);
  assert.match(gift.services[0].reason, /changed on this branch: services\/orders\/server\.js/);
  assert.notEqual(main.services[0].port, gift.services[0].port, 'each env has its own host port');
  assert.deepEqual(main.resources.map((r: any) => [r.name, r.status]), [['db.orders', 'ready'], ['queue.order-events', 'ready'], ['topic.order-placed', 'ready']]);
  const envs = (await call('GET', '/api/envs')).body;
  assert.deepEqual(envs.map((e: any) => e.id).sort(), ['shop--feature-gift-note', 'shop--main']);

  // --- entry points with presets
  const eps = (await call('GET', '/api/envs/shop--main/entrypoints')).body;
  assert.deepEqual(eps.map((e: any) => [e.id, e.kind]), [['create-order', 'http'], ['get-order', 'http'], ['order-event', 'sqs'], ['order-placed', 'sns']]);
  assert.deepEqual(eps[0].presets[0], { name: 'Simple order', headers: {}, body: { sku: 'A1', qty: 2 } });

  // --- http send on main: stub call, row insert, SNS -> SQS, worker receives + deletes, row update, logs
  const stream = sse('shop--main');
  await sleep(300);
  const http = await call('POST', '/api/envs/shop--main/send', { entrypoint: 'create-order', preset: 'Simple order' });
  assert.equal(http.status, 200);
  assert.equal(http.body.response.status, 201);
  const orderId = http.body.response.body.id;
  const runA = http.body.runId;
  const stub = await stream.waitFor('stub', (e) => e.type === 'stub' && e.name === 'payments');
  assert.equal(stub.request.path, '/charge');
  assert.equal(stub.response.status, 200);
  const insert = await stream.waitFor('db insert', (e) => e.type === 'db' && e.table === 'orders' && e.op === 'insert' && e.pk.id === orderId);
  assert.equal(insert.resource, 'db.orders');
  assert.equal(insert.row.sku, 'A1');
  assert.equal(insert.runId, runA, 'the insert is tied to the http run');
  const published = await stream.waitFor('topic arrived', (e) => e.type === 'queue' && e.resource === 'topic.order-placed' && e.state === 'arrived');
  assert.equal(published.by, 'orders-api');
  const arrived = await stream.waitFor('queue arrived', (e) => e.type === 'queue' && e.resource === 'queue.order-events' && e.state === 'arrived' && e.body?.orderId === orderId);
  const received = await stream.waitFor('queue received', (e) => e.type === 'queue' && e.state === 'received' && e.messageId === arrived.messageId);
  const deleted = await stream.waitFor('queue deleted', (e) => e.type === 'queue' && e.state === 'deleted' && e.messageId === arrived.messageId);
  assert.equal(received.by, 'fulfillment');
  log(`message ${arrived.messageId}: arrived -> deleted in ${deleted.ts - arrived.ts} ms`);
  const update = await stream.waitFor('db update', (e) => e.type === 'db' && e.table === 'orders' && e.op === 'update' && e.pk.id === orderId);
  assert.deepEqual(update.changed, ['status']);
  assert.equal(update.row.status, 'shipped');
  const jsonLog = await stream.waitFor('json log', (e) => e.type === 'log' && e.service === 'orders-api' && e.message === 'order placed');
  assert.equal(jsonLog.format, 'json');
  assert.equal(jsonLog.fields.orderId, orderId);
  const fmtLog = await stream.waitFor('logfmt log', (e) => e.type === 'log' && e.service === 'fulfillment' && e.message === 'shipped order' && e.fields.order_id === String(orderId));
  assert.equal(fmtLog.format, 'logfmt');
  await stream.waitFor('run finished', (e) => e.type === 'run' && e.runId === runA && e.state === 'finished');

  // --- SQS send straight into the queue: the worker consumes it within milliseconds; every state is still reported
  const sqs = await call('POST', '/api/envs/shop--main/send', { entrypoint: 'order-event', body: { orderId: 2, sku: 'TEE-2' } });
  assert.equal(sqs.status, 200);
  const runB = sqs.body.runId;
  const mid = sqs.body.response.body.messageId;
  const a2 = await stream.waitFor('sqs arrived', (e) => e.type === 'queue' && e.messageId === mid && e.state === 'arrived');
  assert.equal(a2.runId, runB);
  assert.equal(a2.attributes['verilizer-run-id'], runB);
  await stream.waitFor('sqs received', (e) => e.type === 'queue' && e.messageId === mid && e.state === 'received');
  const d2 = await stream.waitFor('sqs deleted', (e) => e.type === 'queue' && e.messageId === mid && e.state === 'deleted');
  assert.equal(d2.runId, runB);
  await stream.waitFor('shipment insert', (e) => e.type === 'db' && e.table === 'shipments' && e.op === 'insert' && e.row.order_id === 2);
  await stream.waitFor('order 2 log', (e) => e.type === 'log' && e.service === 'fulfillment' && e.fields.order_id === '2');

  // --- SSE ids increase; replay after Last-Event-ID gives only later events
  assert.ok(stream.ids.every((id, i) => i === 0 || id > stream.ids[i - 1]));
  const cut = stream.ids[Math.floor(stream.ids.length / 2)];
  const replay = sse('shop--main', cut);
  await sleep(500);
  assert.ok(replay.ids.length > 0 && replay.ids[0] === cut + 1, `replay starts after ${cut}`);
  await replay.close();

  // --- read APIs
  const queue = (await call('GET', '/api/envs/shop--main/queues/queue.order-events')).body;
  assert.equal(queue.depth, 0);
  assert.deepEqual(queue.history.filter((e: any) => e.messageId === mid).map((e: any) => e.state), ['arrived', 'received', 'deleted']);
  const table = (await call('GET', '/api/envs/shop--main/db/db.orders/tables/orders?limit=10')).body;
  assert.deepEqual(table.pk, ['id']);
  assert.ok(table.columns.some((c: any) => c.name === 'status' && c.type === 'text'));
  assert.equal(table.rows.find((r: any) => r.id === orderId).status, 'shipped');
  const logs = (await call('GET', '/api/envs/shop--main/logs?service=fulfillment&limit=500')).body;
  assert.ok(logs.length > 0 && logs.every((e: any) => e.type === 'log' && e.service === 'fulfillment'));
  const runs = (await call('GET', '/api/envs/shop--main/runs')).body;
  assert.deepEqual(runs.map((r: any) => r.runId), [runA, runB]);
  const runView = (await call('GET', `/api/envs/shop--main/runs/${runA}`)).body;
  assert.equal(runView.request.body.sku, 'A1');
  assert.equal(runView.response.status, 201);
  assert.ok(runView.events.some((e: any) => e.type === 'db' && e.op === 'insert'));
  stream.close();

  // --- the branch env has the new column; main does not
  const giftStream = sse('shop--feature-gift-note');
  const g = await call('POST', '/api/envs/shop--feature-gift-note/send', { entrypoint: 'create-order', body: { sku: 'GIFT', qty: 1, giftNote: 'Happy birthday' } });
  assert.equal(g.body.response.status, 201);
  const gIns = await giftStream.waitFor('gift insert', (e) => e.type === 'db' && e.op === 'insert' && e.table === 'orders');
  assert.equal(gIns.row.gift_note, 'Happy birthday');
  giftStream.close();
  assert.ok(!table.columns.some((c: any) => c.name === 'gift_note'));

  // --- reset: back to seed, history cleared, no rebuild
  const t0 = Date.now();
  assert.equal((await call('POST', '/api/envs/shop--main/reset')).status, 200);
  log(`reset took ${Date.now() - t0} ms`);
  assert.deepEqual((await call('GET', '/api/envs/shop--main/db/db.orders/tables')).body, [{ name: 'orders', rows: 2 }, { name: 'shipments', rows: 1 }]);
  assert.deepEqual((await call('GET', '/api/envs/shop--main/runs')).body, []);
  assert.deepEqual((await call('GET', '/api/envs/shop--main/queues/queue.order-events')).body.history, []);

  // --- saved scenario runs with pass/fail per step
  const sc = (await call('POST', '/api/envs/shop--main/scenarios/place-and-ship/run')).body;
  assert.equal(sc.pass, true, JSON.stringify(sc));
  assert.equal(sc.steps.length, 1);
  await call('PUT', '/api/repos/shop/scenarios/wrong-status', { steps: [{ entrypoint: 'get-order', path: '/orders/999', expect: { status: 200 } }] });
  const wrong = (await call('POST', '/api/envs/shop--main/scenarios/wrong-status/run')).body;
  assert.equal(wrong.pass, false);
  assert.match(wrong.steps[0].detail, /expected status 200, got 404/);

  // --- delete removes containers, networks, volumes and worktrees
  for (const id of ['shop--main', 'shop--feature-gift-note']) assert.equal((await call('DELETE', `/api/envs/${id}`)).status, 200);
  const docker = (...a: string[]) => execFileSync('docker', a, { encoding: 'utf8' }).trim();
  assert.equal(docker('ps', '-a', '--filter', 'label=verilizer.env', '--format', '{{.Names}}'), '');
  assert.equal(docker('network', 'ls', '--filter', 'name=verilizer-shop', '--format', '{{.Name}}'), '');
  assert.equal(docker('ps', '-a', '--filter', 'name=floci-aws-v', '--format', '{{.Names}}'), '');
  assert.equal(docker('volume', 'ls', '-q', '--filter', 'label=floci=true'), '');
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'home', 'worktrees')), []);
  assert.equal(execFileSync('git', ['-C', path.join(tmp, 'shop'), 'status', '--porcelain'], { encoding: 'utf8' }).trim().replace(/^\?\? \.verilizer\/scenarios\/wrong-status\.yaml$/, ''), '', "the user's working tree is untouched");
});
