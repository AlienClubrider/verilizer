import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScenario, checkExpect, scenarioToYaml, validScenarioName } from '../../src/domain/scenario.js';
import type { Stored } from '../../src/domain/events.js';

const yaml = `
steps:
  - entrypoint: create-order
    preset: Simple order
    expect:
      status: 201
      db: [{ resource: db.orders, table: orders, where: { sku: A1 }, count: 1 }]
      queue: [{ resource: queue.order-events, state: deleted }]
      logs: [{ service: fulfillment, contains: shipped }]
`;

const ev = (e: object, id: number) => ({ ts: 0, id, ...e }) as Stored;

test('parse, and write back the same steps', () => {
  const r = parseScenario('place', yaml);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.scenario.steps[0].expect?.db?.[0].table, 'orders');
  const again = parseScenario('place', scenarioToYaml(r.scenario));
  assert.ok(again.ok);
  if (again.ok) assert.deepEqual(again.scenario, r.scenario);
});

test('unknown expect keys and missing steps are plain errors', () => {
  const r = parseScenario('x', 'steps:\n  - entrypoint: a\n    expect: { rows: 1 }\n');
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.errors[0], /expect\.rows is not known; use status, db, queue or logs/);
  const e = parseScenario('x', { steps: [] });
  assert.equal(e.ok, false);
});

test('names cannot escape the scenarios folder', () => {
  assert.ok(validScenarioName('place and ship'));
  assert.ok(!validScenarioName('../etc/passwd'));
  assert.ok(!validScenarioName('a/b'));
});

test('a step passes when status, rows, queue states and logs all match', async () => {
  const r = parseScenario('place', yaml);
  assert.ok(r.ok);
  if (!r.ok) return;
  const events = [
    ev({ type: 'queue', resource: 'queue.order-events', messageId: 'm', state: 'arrived', body: {}, attributes: {} }, 1),
    ev({ type: 'queue', resource: 'queue.order-events', messageId: 'm', state: 'deleted', body: {}, attributes: {} }, 2),
    ev({ type: 'log', service: 'fulfillment', level: 'info', message: 'shipped order', fields: {}, raw: '', format: 'logfmt' }, 3),
  ];
  const calls: unknown[] = [];
  const ok = await checkExpect(r.scenario.steps[0].expect, { status: 201, events, countRows: async (...a) => { calls.push(a); return 1; } });
  assert.deepEqual(ok, { ok: true, detail: 'status 201; 1 orders rows where {"sku":"A1"}; 1 deleted message(s) on queue.order-events; log from fulfillment containing "shipped"' });
  assert.deepEqual(calls, [['db.orders', 'orders', { sku: 'A1' }]]);
});

test('failures say what was expected and what was found', async () => {
  const r = parseScenario('place', yaml);
  if (!r.ok) throw new Error('bad');
  const bad = await checkExpect(r.scenario.steps[0].expect, { status: 500, events: [], countRows: async () => 0 });
  assert.equal(bad.ok, false);
  assert.equal(bad.detail, 'expected status 201, got 500; expected 1 orders rows where {"sku":"A1"}, found 0; expected at least 1 deleted message(s) on queue.order-events, saw 0; no log from fulfillment containing "shipped"');
});
