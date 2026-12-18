import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventLog, changedColumns } from '../../src/domain/events.js';
import { RunTracker } from '../../src/domain/runs.js';

test('event ids increase and replay starts after Last-Event-ID', () => {
  const log = new EventLog(3);
  for (let i = 0; i < 5; i++) log.push({ type: 'service', name: `s${i}`, status: 'ready' });
  assert.deepEqual(log.since(0).map((e) => e.id), [3, 4, 5]);
  assert.deepEqual(log.since(3).map((e) => e.id), [4, 5]);
  assert.deepEqual(log.since(5), []);
  log.clear();
  assert.equal(log.push({ type: 'service', name: 'x', status: 'ready' }).id, 6);
});

test('subscribers get each event; a failing subscriber does not stop others', () => {
  const log = new EventLog();
  const got: number[] = [];
  log.subscribe(() => { throw new Error('bad'); });
  const off = log.subscribe((e) => got.push(e.id));
  log.push({ type: 'service', name: 'a', status: 'x' });
  off();
  log.push({ type: 'service', name: 'b', status: 'x' });
  assert.deepEqual(got, [1]);
});

test('changed columns', () => {
  assert.deepEqual(changedColumns({ id: 1, status: 'paid', n: { a: 1 } }, { id: 1, status: 'shipped', n: { a: 1 } }), ['status']);
  assert.deepEqual(changedColumns(null, { id: 1, a: 2 }), ['id', 'a']);
  assert.deepEqual(changedColumns({ id: 1, a: null }, { id: 1, a: null, gift_note: 'x' }), ['gift_note']);
});

test('runs: explicit run ids win, others go to the newest open run, quiet runs finish', () => {
  let now = 1000;
  const runs = new RunTracker(1500, 30000, () => now);
  const a = runs.start('create-order', {});
  now += 10;
  const b = runs.start('order-event', {});
  assert.equal(runs.attribute(a.runId), a.runId);
  assert.equal(runs.attribute(undefined), b.runId);
  assert.equal(runs.attribute('not-a-run'), b.runId);
  runs.responded(a.runId, { status: 201 });
  runs.responded(b.runId, { status: 200 });
  now += 1000;
  runs.attribute(b.runId);
  now += 600;
  assert.deepEqual(runs.sweep().map((r) => r.runId), [a.runId]);
  now += 1000;
  assert.deepEqual(runs.sweep().map((r) => r.runId), [b.runId]);
  assert.equal(runs.attribute(undefined), undefined);
  assert.equal(runs.get(a.runId)?.state, 'finished');
});

test('a run without a response still finishes after the maximum time', () => {
  let now = 0;
  const runs = new RunTracker(1500, 30000, () => now);
  runs.start('x', {});
  now = 29999;
  assert.equal(runs.sweep().length, 0);
  now = 30000;
  assert.equal(runs.sweep().length, 1);
});
