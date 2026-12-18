// fulfillment: takes order events off SQS, records a shipment and marks the order shipped. Logs in logfmt.
import pg from 'pg';
import { SQSClient, ReceiveMessageCommand, DeleteMessageCommand } from '@aws-sdk/client-sqs';

const db = new pg.Pool({ connectionString: process.env.DB_URL });
const sqs = new SQSClient({});
const queueUrl = process.env.QUEUE_URL;
const q = (v) => (/[\s"=]/.test(String(v)) ? JSON.stringify(String(v)) : String(v));
const log = (level, msg, fields = {}) =>
  console.log([`time=${new Date().toISOString()}`, `level=${level}`, `msg=${q(msg)}`, ...Object.entries(fields).map(([k, v]) => `${k}=${q(v)}`)].join(' '));

await db.query(`CREATE TABLE IF NOT EXISTS shipments (
  id serial PRIMARY KEY, order_id int NOT NULL, status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);
log('info', 'fulfillment worker started', { queue: queueUrl.split('/').pop() });

for (;;) {
  try {
    const { Messages = [] } = await sqs.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 5 }));
    for (const m of Messages) {
      let event;
      try { event = JSON.parse(m.Body); } catch { event = null; }
      if (!event?.orderId) {
        log('warn', 'skipped message without orderId', { messageId: m.MessageId });
      } else {
        await db.query('INSERT INTO shipments (order_id, status) VALUES ($1, $2)', [event.orderId, 'packed']);
        await db.query(`UPDATE orders SET status = 'shipped' WHERE id = $1`, [event.orderId]);
        log('info', 'shipped order', { order_id: event.orderId, sku: event.sku ?? '' });
      }
      await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle }));
    }
  } catch (e) {
    log('error', 'poll failed', { error: e.message });
    await new Promise((r) => setTimeout(r, 1000));
  }
}
