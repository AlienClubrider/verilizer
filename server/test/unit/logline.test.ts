import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLogLine, parseLogfmt } from '../../src/domain/logline.js';

test('json lines: level, message, other fields; time dropped', () => {
  const p = parseLogLine('{"time":"2026-01-01T00:00:00Z","level":"warn","msg":"slow","ms":812,"user":{"id":3}}');
  assert.equal(p.format, 'json');
  assert.equal(p.level, 'warn');
  assert.equal(p.message, 'slow');
  assert.deepEqual(p.fields, { ms: 812, user: { id: 3 } });
});

test('pino numeric levels and severity keys', () => {
  assert.equal(parseLogLine('{"level":50,"msg":"boom"}').level, 'error');
  assert.equal(parseLogLine('{"severity":"WARNING","message":"x"}').level, 'warn');
});

test('logfmt lines with quoted values', () => {
  const p = parseLogLine('time=2026-01-01T00:00:00Z level=info msg="shipped order" order_id=3 note="a \\"b\\""');
  assert.equal(p.format, 'logfmt');
  assert.equal(p.message, 'shipped order');
  assert.deepEqual(p.fields, { order_id: '3', note: 'a "b"' });
});

test('plain text keeps the line and finds a level word', () => {
  const p = parseLogLine('2026-12-18 19:04:09,392 ERROR [main] Could not connect to db');
  assert.equal(p.format, 'text');
  assert.equal(p.level, 'error');
  assert.equal(p.message, '2026-12-18 19:04:09,392 ERROR [main] Could not connect to db');
  assert.equal(parseLogLine('Started in 3 s').level, 'info');
});

test('text with an = sign is not mistaken for logfmt', () => {
  assert.equal(parseLogLine('result = 4 for x=2').format, 'text');
  assert.equal(parseLogfmt('just words here'), null);
});

test('a JSON array or broken JSON is text', () => {
  assert.equal(parseLogLine('[1,2,3]').format, 'text');
  assert.equal(parseLogLine('{"level":"info", broken').format, 'text');
});
