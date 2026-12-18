import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globToRegExp, pickServices, pickResources } from '../../src/domain/selection.js';
import { parseConfig, type VerilizerConfig } from '../../src/domain/config.js';

const cfg = (() => {
  const r = parseConfig(`
version: 1
services:
  api: { path: services/api, image: a, needs: [db.main, auth] }
  auth: { path: services/auth, image: b }
  worker: { path: services/worker, image: c, needs: [queue.jobs], watch: ["services/worker/**", "shared/*.sql"] }
resources:
  db.main: { type: postgres }
  db.other: { type: postgres }
  queue.jobs: { type: sqs }
  topic.news: { type: sns, subscribers: [queue.jobs] }
`);
  if (!r.ok) throw new Error(r.errors.join(' '));
  return r.config as VerilizerConfig;
})();

test('globs', () => {
  assert.ok(globToRegExp('services/api/**').test('services/api/src/a.ts'));
  assert.ok(globToRegExp('services/api/**').test('services/api/x'));
  assert.ok(!globToRegExp('services/api/**').test('services/apix/a'));
  assert.ok(globToRegExp('shared/*.sql').test('shared/a.sql'));
  assert.ok(!globToRegExp('shared/*.sql').test('shared/deep/a.sql'));
  assert.ok(globToRegExp('**/*.md').test('README.md'));
  assert.ok(globToRegExp('**/*.md').test('docs/a/b.md'));
  assert.ok(globToRegExp('./a?.txt').test('ab.txt'));
});

test('no diff runs every service', () => {
  const p = pickServices(cfg, []);
  assert.deepEqual(p.map((x) => x.name), ['api', 'auth', 'worker']);
  assert.match(p[0].reason, /no changes/);
});

test('a diff runs the touched services plus the services they need', () => {
  const p = pickServices(cfg, ['services/api/index.ts', 'README.md']);
  assert.deepEqual(p.map((x) => x.name), ['api', 'auth']);
  assert.match(p.find((x) => x.name === 'api')!.reason, /changed on this branch: services\/api\/index\.ts/);
  assert.equal(p.find((x) => x.name === 'auth')!.reason, 'needed by api');
});

test('extra watch patterns count', () => {
  assert.deepEqual(pickServices(cfg, ['shared/schema.sql']).map((x) => x.name), ['worker']);
});

test('a diff that touches no service runs them all', () => {
  const p = pickServices(cfg, ['docs/x.md']);
  assert.equal(p.length, 3);
  assert.match(p[0].reason, /no service is touched/);
});

test('resources: what picked services need; queues and topics always (cheap); unused databases not', () => {
  assert.deepEqual(pickResources(cfg, ['auth']), ['queue.jobs', 'topic.news']);
  assert.deepEqual(pickResources(cfg, ['api', 'auth']), ['db.main', 'queue.jobs', 'topic.news']);
});
