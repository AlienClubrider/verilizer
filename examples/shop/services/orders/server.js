// orders-api: takes orders, charges them through the payments service, stores them, announces them on SNS.
import http from 'node:http';
import pg from 'pg';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';

const db = new pg.Pool({ connectionString: process.env.DB_URL });
const sns = new SNSClient({});
const log = (level, msg, fields = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }));

async function migrate() {
  await db.query(`CREATE TABLE IF NOT EXISTS orders (
    id serial PRIMARY KEY, sku text NOT NULL, qty int NOT NULL, status text NOT NULL DEFAULT 'new',
    created_at timestamptz NOT NULL DEFAULT now())`);
}

async function charge(order) {
  const res = await fetch(`${process.env.PAYMENTS_URL}/charge`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sku: order.sku, qty: order.qty, amountCents: order.qty * 1250 }),
  });
  return res.ok;
}

async function createOrder(input) {
  if (typeof input?.sku !== 'string' || !Number.isInteger(input?.qty) || input.qty < 1) return [400, { error: 'sku (text) and qty (whole number) are required' }];
  const paid = await charge(input);
  if (!paid) { log('warn', 'payment declined', { sku: input.sku }); return [402, { error: 'payment declined' }]; }
  const { rows } = await db.query('INSERT INTO orders (sku, qty, status) VALUES ($1, $2, $3) RETURNING *', [input.sku, input.qty, 'paid']);
  const order = rows[0];
  await sns.send(new PublishCommand({ TopicArn: process.env.ORDER_TOPIC_ARN, Message: JSON.stringify({ orderId: order.id, sku: order.sku, qty: order.qty }) }));
  log('info', 'order placed', { orderId: order.id, sku: order.sku, qty: order.qty });
  return [201, order];
}

const server = http.createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true });
    if (req.method === 'POST' && req.url === '/orders') {
      let raw = '';
      for await (const c of req) raw += c;
      let input;
      try { input = JSON.parse(raw || '{}'); } catch { return send(400, { error: 'body must be JSON' }); }
      const [status, body] = await createOrder(input);
      return send(status, body);
    }
    const m = /^\/orders\/(\d+)$/.exec(req.url);
    if (req.method === 'GET' && m) {
      const { rows } = await db.query('SELECT * FROM orders WHERE id = $1', [Number(m[1])]);
      return rows.length ? send(200, rows[0]) : send(404, { error: 'no such order' });
    }
    send(404, { error: 'not found' });
  } catch (e) {
    log('error', 'request failed', { error: e.message });
    send(500, { error: e.message });
  }
});

await migrate();
server.listen(8080, () => log('info', 'orders-api listening', { port: 8080 }));
