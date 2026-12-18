// Verilizer edge: runs inside each environment (node:22-alpine, no dependencies).
// 1. AWS tap on :4566. Services get AWS_ENDPOINT_URL pointing here; every call is passed to floci unchanged and
//    SQS sends/receives/deletes and SNS publishes are written to stdout as one JSON line each, so a message
//    consumed within milliseconds is still seen.
// 2. Stubs: one port per stub from VERILIZER_STUBS, answering outside calls with the routes from verilizer.yaml.
import http from 'node:http';

const FLOCI = new URL(process.env.VERILIZER_FLOCI_URL || 'http://floci:4566');
const STUBS = JSON.parse(process.env.VERILIZER_STUBS || '[]');
const TOPICS = JSON.parse(process.env.VERILIZER_TOPICS || '{}'); // topicArn -> [queueUrl]
const RUN_ATTR = 'verilizer-run-id';

const emit = (o) => process.stdout.write(JSON.stringify({ verilizer: o.kind, ts: Date.now(), ...o }) + '\n');
const asBody = (s) => { if (typeof s !== 'string') return s; try { return JSON.parse(s); } catch { return s; } };
const known = new Map(); // messageId -> runId (messages seen arriving)
const receipts = new Map(); // receipt handle -> messageId
const remember = (map, k, v) => { map.set(k, v); if (map.size > 50000) map.delete(map.keys().next().value); };
const clientIp = (req) => (req.socket.remoteAddress || '').replace(/^::ffff:/, '');

function decodeXml(s) {
  return s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
}
const tag = (xml, t) => { const m = new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(xml); return m ? decodeXml(m[1]) : undefined; };
const tagsAll = (xml, t) => [...xml.matchAll(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`, 'g'))].map((m) => m[1]);

function jsonAttrs(attrs) {
  const out = {};
  for (const [k, v] of Object.entries(attrs || {})) out[k] = v?.StringValue ?? v?.BinaryValue ?? '';
  return out;
}
function queryAttrs(params, prefix) {
  const out = {};
  for (let i = 1; params.has(`${prefix}.${i}.Name`); i++) {
    out[params.get(`${prefix}.${i}.Name`)] = params.get(`${prefix}.${i}.Value.StringValue`) ?? params.get(`${prefix}.${i}.Value.BinaryValue`) ?? '';
  }
  return out;
}
function xmlAttrs(msgXml) {
  const out = {};
  for (const a of tagsAll(msgXml, 'MessageAttribute')) out[tag(a, 'Name')] = tag(a, 'StringValue') ?? '';
  return out;
}
const queueName = (url) => String(url || '').split('/').pop();

function readBody(req) {
  return new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => resolve(Buffer.concat(c))); });
}

function toFloci(method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const h = { ...headers, host: FLOCI.host };
    delete h['transfer-encoding'];
    h['content-length'] = String(body.length);
    const r = http.request({ hostname: FLOCI.hostname, port: FLOCI.port, method, path, headers: h }, (res) => {
      readBody(res).then((b) => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    r.on('error', reject);
    r.end(body);
  });
}

// Sends seen on their way to floci, before floci answers with a message id. A consumer that is already
// long-polling can get the message before the sender gets its reply; the receive then matches the pending send.
const pending = new Map(); // queue name -> [{ body, attributes, src, ts }]

function noteSend(queueUrl, body, attributes, src) {
  const q = queueName(queueUrl);
  const list = pending.get(q) || [];
  list.push({ body: String(body ?? ''), attributes: attributes || {}, src, ts: Date.now() });
  if (list.length > 1000) list.shift();
  pending.set(q, list);
}

function takePending(queueUrl, body) {
  const list = pending.get(queueName(queueUrl)) || [];
  const i = list.findIndex((p) => p.body === String(body ?? ''));
  return i < 0 ? null : list.splice(i, 1)[0];
}

function arrived(queueUrl, messageId, body, attributes, src, how) {
  if (!messageId || known.has(messageId)) return;
  const sent = takePending(queueUrl, body);
  const attrs = { ...(attributes || {}), ...(sent?.attributes || {}) };
  remember(known, messageId, attrs[RUN_ATTR] ?? null);
  emit({ kind: 'queue', state: 'arrived', queue: queueName(queueUrl), messageId, body: asBody(body), attributes: attrs, src: sent?.src ?? src, how, ...(sent ? { ts: sent.ts } : {}), runId: attrs[RUN_ATTR] });
}

function received(queueUrl, m, src) {
  if (!known.has(m.messageId)) arrived(queueUrl, m.messageId, m.body, m.attributes, null, 'seen when received');
  if (m.receipt) remember(receipts, m.receipt, m.messageId);
  emit({ kind: 'queue', state: 'received', queue: queueName(queueUrl), messageId: m.messageId, body: asBody(m.body), attributes: m.attributes || {}, src, runId: known.get(m.messageId) ?? undefined });
}

function deleted(queueUrl, receipt, src) {
  const messageId = receipts.get(receipt) || /messageId=([^:]+)/.exec(receipt || '')?.[1];
  if (!messageId) return;
  emit({ kind: 'queue', state: 'deleted', queue: queueName(queueUrl), messageId, src, runId: known.get(messageId) ?? undefined });
}

/** After an SNS publish, look into subscriber queues so the delivered copy shows as arrived right away. */
async function peekSubscribers(topicArn, attributes) {
  for (const url of TOPICS[topicArn] || []) {
    try {
      const res = await fetch(`${FLOCI.origin}/_aws/sqs/messages?QueueUrl=${encodeURIComponent(url)}&ShowInvisible=true`, {
        headers: { accept: 'application/json', authorization: 'AWS4-HMAC-SHA256 Credential=test/20260101/us-east-1/sqs/aws4_request, SignedHeaders=host, Signature=verilizer' },
      });
      if (!res.ok) continue;
      const text = await res.text();
      let msgs = [];
      try {
        const j = JSON.parse(text);
        msgs = (j.ReceiveMessageResponse?.ReceiveMessageResult?.Message ?? j.Messages ?? j.messages ?? []);
        if (!Array.isArray(msgs)) msgs = [msgs];
        msgs = msgs.map((m) => ({ messageId: m.MessageId, body: m.Body, attributes: jsonAttrs(m.MessageAttributes) }));
      } catch {
        msgs = tagsAll(text, 'Message').map((x) => ({ messageId: tag(x, 'MessageId'), body: tag(x, 'Body'), attributes: xmlAttrs(x) }));
      }
      for (const m of msgs) arrived(url, m.messageId, m.body, { ...attributes, ...m.attributes }, null, `from ${topicArn.split(':').pop()}`);
    } catch { /* peek is best effort; the receive path still reports the message */ }
  }
}

function beforeSend(req, reqBody) {
  const src = clientIp(req);
  const target = req.headers['x-amz-target'] || '';
  if (target === 'AmazonSQS.SendMessage' || target === 'AmazonSQS.SendMessageBatch') {
    const q = JSON.parse(reqBody.toString('utf8') || '{}');
    if (target.endsWith('Batch')) for (const e of q.Entries || []) noteSend(q.QueueUrl, e.MessageBody, jsonAttrs(e.MessageAttributes), src);
    else noteSend(q.QueueUrl, q.MessageBody, jsonAttrs(q.MessageAttributes), src);
    return;
  }
  if (!String(req.headers['content-type'] || '').includes('x-www-form-urlencoded')) return;
  const p = new URLSearchParams(reqBody.toString('utf8'));
  if (p.get('Action') === 'SendMessage') {
    noteSend(p.get('QueueUrl') || req.url.split('?')[0], p.get('MessageBody'), queryAttrs(p, 'MessageAttribute'), src);
  }
}

function observe(req, reqBody, res) {
  const src = clientIp(req);
  const target = req.headers['x-amz-target'] || '';
  const ok = res.status >= 200 && res.status < 300;
  if (!ok) return;
  const text = res.body.toString('utf8');
  if (target.startsWith('AmazonSQS.')) {
    const action = target.slice('AmazonSQS.'.length);
    const q = JSON.parse(reqBody.toString('utf8') || '{}');
    const r = text ? JSON.parse(text) : {};
    if (action === 'SendMessage') arrived(q.QueueUrl, r.MessageId, q.MessageBody, jsonAttrs(q.MessageAttributes), src);
    else if (action === 'SendMessageBatch') {
      for (const s of r.Successful || []) { const e = (q.Entries || []).find((x) => x.Id === s.Id) || {}; arrived(q.QueueUrl, s.MessageId, e.MessageBody, jsonAttrs(e.MessageAttributes), src); }
    } else if (action === 'ReceiveMessage') {
      for (const m of r.Messages || []) received(q.QueueUrl, { messageId: m.MessageId, body: m.Body, attributes: jsonAttrs(m.MessageAttributes), receipt: m.ReceiptHandle }, src);
    } else if (action === 'DeleteMessage') deleted(q.QueueUrl, q.ReceiptHandle, src);
    else if (action === 'DeleteMessageBatch') for (const e of q.Entries || []) deleted(q.QueueUrl, e.ReceiptHandle, src);
    return;
  }
  const ct = String(req.headers['content-type'] || '');
  if (!ct.includes('x-www-form-urlencoded')) return;
  const p = new URLSearchParams(reqBody.toString('utf8'));
  const action = p.get('Action');
  const queueUrl = p.get('QueueUrl') || (req.url !== '/' ? `${FLOCI.origin}${req.url.split('?')[0]}` : '');
  if (action === 'SendMessage') arrived(queueUrl, tag(text, 'MessageId'), p.get('MessageBody'), queryAttrs(p, 'MessageAttribute'), src);
  else if (action === 'ReceiveMessage') {
    for (const x of tagsAll(text, 'Message')) received(queueUrl, { messageId: tag(x, 'MessageId'), body: tag(x, 'Body'), attributes: xmlAttrs(x), receipt: tag(x, 'ReceiptHandle') }, src);
  } else if (action === 'DeleteMessage') deleted(queueUrl, p.get('ReceiptHandle'), src);
  else if (action === 'Publish') {
    const topicArn = p.get('TopicArn') || p.get('TargetArn');
    const attributes = {};
    for (let i = 1; p.has(`MessageAttributes.entry.${i}.Name`); i++) attributes[p.get(`MessageAttributes.entry.${i}.Name`)] = p.get(`MessageAttributes.entry.${i}.Value.StringValue`) ?? '';
    emit({ kind: 'sns', topic: String(topicArn).split(':').pop(), messageId: tag(text, 'MessageId'), body: asBody(p.get('Message')), attributes, src, runId: attributes[RUN_ATTR] });
    peekSubscribers(topicArn, attributes);
  }
}

http.createServer(async (req, res) => {
  if (req.url === '/__verilizer/health') { res.writeHead(200).end('ok'); return; }
  const body = await readBody(req);
  try { beforeSend(req, body); } catch { /* not a send we can read */ }
  try {
    const up = await toFloci(req.method, req.url, req.headers, body);
    const h = { ...up.headers };
    delete h['transfer-encoding'];
    h['content-length'] = String(up.body.length);
    res.writeHead(up.status, h);
    res.end(up.body);
    try { observe(req, body, up); } catch (e) { process.stderr.write(`tap could not read ${req.headers['x-amz-target'] || req.url}: ${e.message}\n`); }
  } catch (e) {
    res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ message: `Verilizer could not reach floci: ${e.message}` }));
  }
}).listen(4566, () => process.stderr.write('verilizer edge: aws tap on 4566\n'));

// ---- stubs ----
function routeFor(stub, method, path) {
  return stub.routes.find((r) => {
    const [m, p] = r.match.split(' ');
    if (m !== method && m !== '*' && m !== 'ANY') return false;
    const re = new RegExp('^' + p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '/?$');
    return re.test(path);
  });
}

for (const stub of STUBS) {
  http.createServer(async (req, res) => {
    const started = Date.now();
    const raw = (await readBody(req)).toString('utf8');
    const path = (req.url || '/').split('?')[0];
    const route = routeFor(stub, req.method, path);
    const status = route ? route.status ?? 200 : 404;
    const out = route ? route.body ?? '' : { error: `Verilizer stub ${stub.name} has no route for ${req.method} ${path}` };
    if (route?.delayMs) await new Promise((r) => setTimeout(r, route.delayMs));
    const text = typeof out === 'string' ? out : JSON.stringify(out);
    res.writeHead(status, { 'content-type': typeof out === 'string' ? 'text/plain' : 'application/json', ...(route?.headers || {}) });
    res.end(text);
    emit({
      kind: 'stub', name: stub.name, src: clientIp(req), runId: req.headers['x-verilizer-run-id'] || undefined,
      request: { method: req.method, path: req.url, headers: req.headers, body: asBody(raw) },
      response: { status, body: out, ms: Date.now() - started, matched: route ? route.match : null },
    });
  }).listen(stub.port, () => process.stderr.write(`verilizer edge: stub ${stub.name} on ${stub.port}\n`));
}
