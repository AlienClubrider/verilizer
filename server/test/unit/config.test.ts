import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig, fillPlaceholders } from '../../src/domain/config.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const shopYaml = fs.readFileSync(path.join(repoRoot, 'examples/shop/verilizer.yaml'), 'utf8');

// The shape the MCP's agent wrote for a Java repo (schedule entry point without a schedule key, sqs with service).
const agentYaml = `
version: 1
services:
  orders:
    path: orders
    dockerfile: orders/Dockerfile
    port: 8081
    env: { DB_URL: "\${db.orders.url}", SPRING_DATASOURCE_URL: "\${db.orders.jdbcUrl}", DB_USER: "\${db.orders.user}", DB_PASSWORD: "\${db.orders.password}", Q: "\${queue.order-events.url}" }
    needs: [db.orders, queue.order-events]
    watch: ["orders/**"]
  billing:
    path: billing
    build: .verilizer/billing.Dockerfile
    port: 8082
    health: /health
    env: { ORDER_EVENTS_QUEUE: "\${queue.order-events.name}", INVOICE_BUCKET: "\${bucket.invoices.name}" }
    needs: [queue.order-events, bucket.invoices]
resources:
  db.orders: { type: postgres, seed: .verilizer/seed/orders.sql }
  queue.order-events: { type: sqs }
  bucket.invoices: { type: s3 }
stubs:
  payments: { env: PAYMENTS_URL, routes: [{ match: "POST /charge", status: 200, body: { status: charged } }] }
entrypoints:
  - { id: orders-create, kind: http, service: orders, method: POST, path: /orders, presets: [{ name: Simple order, body: { sku: X, qty: 2 } }] }
  - { id: billing-order-event, kind: sqs, service: billing, queue: queue.order-events, presets: [{ name: Order placed, body: { id: 1 } }] }
  - { id: billing-close, kind: schedule, service: billing, presets: [{ name: Run now }] }
scenarios: .verilizer/scenarios
`;

test('the sample shop config is valid', () => {
  const r = parseConfig(shopYaml);
  assert.deepEqual(r.errors, []);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(Object.keys(r.config.services), ['orders-api', 'fulfillment']);
  assert.equal(r.config.resources['topic.order-placed'].subscribers?.[0], 'queue.order-events');
  assert.equal(r.config.entrypoints.find((e) => e.id === 'create-order')?.presets[0].name, 'Simple order');
});

test('an agent-written config with every placeholder kind is valid', () => {
  const r = parseConfig(agentYaml);
  assert.deepEqual(r.errors, []);
});

test('watch defaults to the service path', () => {
  const r = parseConfig('version: 1\nservices:\n  a: { path: svc/a/, image: nginx }\n');
  assert.ok(r.ok);
  if (r.ok) assert.deepEqual(r.config.services.a.watch, ['svc/a/**']);
});

test('errors are plain sentences naming the problem', () => {
  const r = parseConfig(`
version: 1
services:
  api:
    image: x
    build: y
    env: { A: "\${db.missing.url}", B: "\${queue.q.port}", C: "\${foo.bar}" }
    needs: [db.nope]
resources:
  queue.q: { type: sqs }
  orders: { type: postgres }
  topic.t: { type: sns, subscribers: [queue.none] }
entrypoints:
  - { id: e1, kind: http, service: ghost, method: POST, path: /x }
  - { id: e2, kind: sqs, queue: queue.other }
  - { id: e3, kind: carrier-pigeon }
`);
  assert.equal(r.ok, false);
  const all = r.errors.join('\n');
  assert.match(all, /Service api needs exactly one of build, dockerfile, image or java \(it has build and image\)\./);
  assert.match(all, /Service api needs db\.nope, but there is no resource or service with that name\./);
  assert.match(all, /env A uses \$\{db\.missing\.url\}, but there is no postgres resource named db\.missing\./);
  assert.match(all, /env B uses \$\{queue\.q\.port\}, but queue values are url, name, arn\./);
  assert.match(all, /env C uses \$\{foo\.bar\}, which is not a value Verilizer knows\./);
  assert.match(all, /Resource orders is a postgres, so its name must look like db\.<name>/);
  assert.match(all, /Topic topic\.t lists subscriber queue\.none, but there is no sqs resource with that name\./);
  assert.match(all, /Entry point e1 points at service ghost, which is not in services\./);
  assert.match(all, /Entry point e2 points at queue queue\.other, but there is no sqs resource with that name\./);
  assert.match(all, /Entry point e3 has kind "carrier-pigeon"; use one of http, sqs, sns, s3, schedule\./);
});

test('broken YAML says which line', () => {
  const r = parseConfig('version: 1\nservices:\n  a: [unclosed\n');
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /^verilizer\.yaml is not valid YAML on line \d+/);
});

test('placeholders are filled and unknown ones left visible', () => {
  assert.equal(fillPlaceholders('postgres://${db.a.host}:${db.a.port}/x?${nope}', (e) => ({ 'db.a.host': 'h', 'db.a.port': '5432' } as Record<string, string>)[e]),
    'postgres://h:5432/x?${nope}');
});
