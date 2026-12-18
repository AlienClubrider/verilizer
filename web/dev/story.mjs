// The fake server's world: the same shop-orders story as the approved mock-up.
// Scripts emit contract events with realistic gaps; `t.wait(ms)` is scaled by FAKE_SPEED.

export const REPO = { id: "shop-orders", name: "shop-orders", path: "/home/dev/work/shop-orders" };

const FULL = {
  services: ["orders-api", "refund-worker"],
  resources: [
    { name: "db.orders", type: "postgres" },
    { name: "queue.orders-queue", type: "sqs", producers: ["orders-api"], consumers: ["refund-worker"] },
    { name: "topic.order-events", type: "sns", subscribers: ["notify", "analytics"] },
  ],
};

export const BRANCHES = [
  { name: "feat/order-refunds", default: false, changed: 14, ...FULL, entrypoints: ["refund", "create", "get", "sqs", "sns"] },
  { name: "fix/invoice-rounding", default: false, changed: 3, services: ["orders-api"], resources: [{ name: "db.orders", type: "postgres" }], entrypoints: ["create", "get"] },
  {
    name: "chore/bump-pg-16",
    default: false,
    changed: 1,
    services: [],
    resources: [{ name: "db.orders", type: "postgres" }],
    entrypoints: [],
    fails: "Postgres 16 didn't become healthy in 60 s: the seed file .verilizer/seed/orders.sql uses a function Postgres 16 removed.",
  },
  { name: "main", default: true, changed: 0, ...FULL, entrypoints: ["refund", "create", "get", "sqs", "sns"] },
];

export const PORTS = { "orders-api": 3000, "refund-worker": null };

export function entrypoints() {
  return [
    {
      id: "refund", kind: "http", service: "orders-api", method: "POST", path: "/orders/ord_8F2K/refund", source: "refunds.controller.ts",
      presets: [{ name: "Refund an order", headers: { "content-type": "application/json", "x-request-id": "req_7d1c", authorization: "Bearer test-staff" }, body: { amount_cents: 2499, currency: "usd", reason: "damaged_in_transit", notify_customer: true } }],
    },
    {
      id: "create", kind: "http", service: "orders-api", method: "POST", path: "/orders", source: "orders.controller.ts",
      presets: [{ name: "Create an order", headers: { "content-type": "application/json", "x-request-id": "req_91aa" }, body: { customer_id: "cus_3NQ", items: [{ sku: "MUG-BLK", qty: 2, price_cents: 1450 }], shipping: "standard" } }],
    },
    {
      id: "get", kind: "http", service: "orders-api", method: "GET", path: "/orders/ord_8F2K", source: "orders.controller.ts",
      presets: [{ name: "Get an order", headers: { "x-request-id": "req_02fe" }, body: null }],
    },
    {
      id: "sqs", kind: "sqs", queue: "queue.orders-queue", source: "refund.handler.ts",
      presets: [{ name: "RefundRequested", headers: { MessageGroupId: "ord_5TQ1", type: "RefundRequested" }, body: { type: "RefundRequested", order_id: "ord_5TQ1", refund_id: "ref_0Q9", amount_cents: 1200 } }],
    },
    {
      id: "sns", kind: "sns", topic: "topic.order-events", source: "events/order.ts",
      presets: [{ name: "order.cancelled", headers: { event_type: "order.cancelled" }, body: { event: "order.cancelled", order_id: "ord_2LM4", cancelled_by: "customer" } }],
    },
  ];
}

export function seedTables() {
  const orders = [
    ["ord_8F2K", "cus_3NQ", "paid", 2499, "2026-12-18 14:02:11"],
    ["ord_5TQ1", "cus_9AB", "paid", 1200, "2026-12-18 13:47:50"],
    ["ord_2LM4", "cus_7XC", "paid", 5800, "2026-12-18 12:15:03"],
    ["ord_9PZ0", "cus_1KD", "shipped", 3150, "2026-12-17 18:40:22"],
    ["ord_4HJ8", "cus_3NQ", "delivered", 899, "2026-12-16 09:12:47"],
    ["ord_7RW3", "cus_5LM", "refunded", 4200, "2026-12-15 16:31:09"],
  ].map(([id, customer_id, status, total_cents, updated_at]) => ({ id, customer_id, status, total_cents, updated_at }));
  const refunds = [
    ["ref_0Q9", "ord_5TQ1", 1200, "requested", null, "2026-12-18 13:50:02"],
    ["ref_7AA", "ord_7RW3", 4200, "succeeded", "re_3QdA9", "2026-12-15 16:31:09"],
  ].map(([id, order_id, amount_cents, status, provider_ref, created_at]) => ({ id, order_id, amount_cents, status, provider_ref, created_at }));
  const outbox = [{ id: 311, topic: "order-events", payload: { event: "order.shipped", order_id: "ord_9PZ0" }, sent_at: "2026-12-17 18:40:23" }];
  return {
    orders: { columns: [["id", "text"], ["customer_id", "text"], ["status", "text"], ["total_cents", "int4"], ["updated_at", "timestamptz"]], pk: ["id"], rows: orders },
    refunds: { columns: [["id", "text"], ["order_id", "text"], ["amount_cents", "int4"], ["status", "text"], ["provider_ref", "text"], ["created_at", "timestamptz"]], pk: ["id"], rows: refunds },
    outbox: { columns: [["id", "int8"], ["topic", "text"], ["payload", "jsonb"], ["sent_at", "timestamptz"]], pk: ["id"], rows: outbox },
  };
}

export const SCENARIOS = [
  {
    name: "refund-happy-path",
    steps: [
      {
        entrypoint: "refund",
        preset: "Refund an order",
        expect: {
          status: 202,
          db: [{ resource: "db.orders", table: "orders", where: { id: "ord_8F2K", status: "refunded" }, count: 1 }],
          queue: [{ resource: "queue.orders-queue", state: "deleted", count: 1 }],
          logs: [{ service: "refund-worker", contains: "payments stub: refund created" }],
        },
      },
    ],
  },
  {
    name: "cancel-sends-refund",
    steps: [
      { entrypoint: "create", preset: "Create an order", expect: { status: 201 } },
      { entrypoint: "sns", preset: "order.cancelled", expect: { queue: [{ resource: "queue.orders-queue", state: "arrived", count: 1 }] } },
    ],
  },
];

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

let seq = 0;
const nextId = (prefix) => `${prefix}_${(Date.now().toString(36) + (seq++).toString(36)).slice(-4).toUpperCase()}`;
const uuid = () => crypto.randomUUID();

/**
 * Each script gets `t`: { log(service, raw), insert(table,row), update(table,id,patch), queue(resource,id,state,body,attrs),
 * stub(name, req, res), respond(response), wait(ms), has(name) }.
 */
export const SCRIPTS = {
  async refund(t, req) {
    const id = (req.path.match(/ord_\w+/) || ["ord_8F2K"])[0];
    const body = req.body || {};
    const amt = body.amount_cents ?? 0;
    const refundId = nextId("ref");
    t.log("orders-api", JSON.stringify({ level: "info", msg: `POST ${req.path}`, request_id: req.headers["x-request-id"] || "req_new", ip: "172.18.0.1" }));
    await t.wait(266);
    t.log("orders-api", JSON.stringify({ level: "info", msg: "refund requested", order_id: id, amount_cents: amt, reason: body.reason }));
    await t.wait(224);
    t.insert("refunds", { id: refundId, order_id: id, amount_cents: amt, status: "requested", provider_ref: null, created_at: stamp() });
    await t.wait(350);
    t.update("orders", id, { status: "refund_pending", updated_at: stamp() });
    await t.wait(294);
    const mid = uuid();
    t.log("orders-api", JSON.stringify({ level: "info", msg: "enqueued RefundRequested", queue: "orders-queue", message_id: mid }));
    const msg = { type: "RefundRequested", order_id: id, refund_id: refundId, amount_cents: amt, reason: body.reason };
    t.queue("queue.orders-queue", mid, "arrived", msg, { SentBy: "orders-api", ApproximateReceiveCount: 0 });
    await t.wait(182);
    t.log("orders-api", JSON.stringify({ level: "info", msg: "202 Accepted", status: 202, duration_ms: 84 }));
    t.respond({ status: 202, headers: { "content-type": "application/json" }, body: { refund_id: refundId, order_id: id, status: "requested" }, ms: 84 });
    await t.wait(630);
    t.queue("queue.orders-queue", mid, "received", undefined, { ReceivedBy: "refund-worker", ApproximateReceiveCount: 1 });
    t.log("refund-worker", `level=info msg="message received" type=RefundRequested receive_count=1 waited_ms=612`);
    await t.wait(350);
    t.queue("queue.orders-queue", mid, "deleted");
    t.stub("payments", { method: "POST", path: "/refunds", body: { amount_cents: amt } }, { status: 200, body: { id: "re_9TkL2" } });
    t.log("refund-worker", `level=info msg="payments stub: refund created" provider=stripe-stub provider_ref=re_9TkL2 amount_cents=${amt}`);
    await t.wait(224);
    t.log("refund-worker", `level=warn msg="slow query" table=refunds duration_ms=312 threshold_ms=250`);
    await t.wait(210);
    t.update("refunds", refundId, { status: "succeeded", provider_ref: "re_9TkL2" });
    await t.wait(350);
    t.update("orders", id, { status: "refunded", updated_at: stamp() });
    await t.wait(315);
    t.log("refund-worker", `level=info msg="published" topic=order-events event=order.refunded`);
    t.queue("topic.order-events", uuid(), "arrived", { event: "order.refunded", order_id: id, refund_id: refundId, amount_cents: amt, notify_customer: body.notify_customer }, { PublishedBy: "refund-worker", Delivered: "2 of 2" });
    await t.wait(600);
  },

  async create(t, req) {
    const body = req.body || {};
    t.log("orders-api", JSON.stringify({ level: "info", msg: "POST /orders", request_id: req.headers["x-request-id"] || "req_new" }));
    await t.wait(266);
    const total = (body.items || []).reduce((a, i) => a + (i.qty || 1) * (i.price_cents || 0), 0);
    if (!body.customer_id) {
      t.log("orders-api", JSON.stringify({ level: "error", msg: "validation failed", field: "customer_id", error: "required" }));
      t.respond({ status: 422, headers: { "content-type": "application/json" }, body: { error: "customer_id is required" }, ms: 9 });
      return;
    }
    t.log("orders-api", JSON.stringify({ level: "info", msg: "order created", customer_id: body.customer_id, items: (body.items || []).length, total_cents: total }));
    await t.wait(210);
    const id = nextId("ord");
    t.insert("orders", { id, customer_id: body.customer_id, status: "pending", total_cents: total, updated_at: stamp() });
    await t.wait(350);
    const outId = t.nextOutbox();
    if (t.has("topic.order-events")) {
      t.insert("outbox", { id: outId, topic: "order-events", payload: { event: "order.created", order_id: id }, sent_at: null });
      await t.wait(280);
    }
    t.log("orders-api", JSON.stringify({ level: "info", msg: "201 Created", status: 201, duration_ms: 57 }));
    t.respond({ status: 201, headers: { "content-type": "application/json" }, body: { id, status: "pending", total_cents: total }, ms: 57 });
    if (t.has("topic.order-events")) {
      await t.wait(350);
      t.queue("topic.order-events", uuid(), "arrived", { event: "order.created", order_id: id, total_cents: total }, { PublishedBy: "orders-api", Delivered: "2 of 2" });
      await t.wait(400);
      t.update("outbox", outId, { sent_at: stamp() });
    }
  },

  async get(t, req) {
    const id = (req.path.match(/ord_\w+/) || ["ord_8F2K"])[0];
    t.log("orders-api", JSON.stringify({ level: "info", msg: `GET ${req.path}`, request_id: req.headers["x-request-id"] || "req_new" }));
    await t.wait(210);
    t.log("orders-api", JSON.stringify({ level: "debug", msg: "cache miss", key: `order:${id}` }));
    await t.wait(175);
    const row = t.row("orders", id);
    if (!row) {
      t.log("orders-api", JSON.stringify({ level: "info", msg: "404 Not Found", status: 404, duration_ms: 6 }));
      t.respond({ status: 404, headers: { "content-type": "application/json" }, body: { error: "order not found" }, ms: 6 });
      return;
    }
    t.log("orders-api", `INFO  200 OK in 12 ms`);
    t.respond({ status: 200, headers: { "content-type": "application/json" }, body: row, ms: 12 });
  },

  async sqs(t, req) {
    const body = req.body || {};
    const mid = uuid();
    t.queue("queue.orders-queue", mid, "arrived", body, { ...req.headers, SentBy: "verilizer (you)", ApproximateReceiveCount: 0 });
    t.respond(undefined);
    await t.wait(700);
    t.queue("queue.orders-queue", mid, "received", undefined, { ReceivedBy: "refund-worker", ApproximateReceiveCount: 1 });
    t.log("refund-worker", `level=info msg="message received" type=${body.type || "message"} receive_count=1 waited_ms=731`);
    await t.wait(280);
    t.queue("queue.orders-queue", mid, "deleted");
    t.stub("payments", { method: "POST", path: "/refunds", body: { amount_cents: body.amount_cents } }, { status: 200, body: { id: "re_2HcW1" } });
    t.log("refund-worker", `level=info msg="payments stub: refund created" provider=stripe-stub provider_ref=re_2HcW1 amount_cents=${body.amount_cents}`);
    await t.wait(210);
    if (body.refund_id && t.row("refunds", body.refund_id)) {
      t.update("refunds", body.refund_id, { status: "succeeded", provider_ref: "re_2HcW1" });
      await t.wait(350);
    }
    if (body.order_id && t.row("orders", body.order_id)) t.update("orders", body.order_id, { status: "refunded", updated_at: stamp() });
    await t.wait(300);
  },

  async sns(t, req) {
    const body = req.body || {};
    t.queue("topic.order-events", uuid(), "arrived", body, { ...req.headers, PublishedBy: "verilizer (you)", Delivered: "2 of 2" });
    t.respond(undefined);
    await t.wait(900);
  },
};
