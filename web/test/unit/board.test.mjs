import { test } from "node:test";
import assert from "node:assert/strict";
import { Board } from "../../public/js/core/board.js";

const env = {
  services: [{ name: "api", status: "ready" }, { name: "worker", status: "ready" }],
  resources: [
    { name: "db.orders", type: "postgres", status: "ready" },
    { name: "queue.jobs", type: "sqs", status: "ready" },
    { name: "topic.events", type: "sns", status: "ready", subscribers: ["a", "b"] },
  ],
};

function seeded() {
  const b = new Board(env);
  b.loadTable("db.orders", "orders", {
    columns: [{ name: "id", type: "text" }, { name: "status", type: "text" }],
    pk: ["id"],
    rows: [{ id: "o1", status: "paid" }, { id: "o2", status: "paid" }],
  });
  return b;
}

test("an event with the same id is applied once", () => {
  const b = seeded();
  const ev = { id: 7, ts: 1000, type: "log", service: "api", level: "info", message: "hi", raw: "hi", format: "text" };
  assert.ok(b.apply(ev));
  assert.equal(b.apply({ ...ev }), null);
  assert.equal(b.logs.get("api").length, 1);
});

test("log lines from a snapshot and the stream are not doubled", () => {
  const b = seeded();
  b.loadLogs("api", [{ ts: 5, raw: "a", message: "a" }]);
  b.loadLogs("api", [{ ts: 5, raw: "a", message: "a" }]);
  assert.equal(b.logs.get("api").length, 1);
});

test("a late, older log line is placed in time order", () => {
  const b = seeded();
  b.apply({ id: 2, ts: 20, type: "log", service: "api", raw: "second" });
  b.apply({ id: 1, ts: 10, type: "log", service: "api", raw: "first" });
  assert.deepEqual(b.logs.get("api").map((e) => e.raw), ["first", "second"]);
});

test("rows inserted or changed in a run stay marked until the next run", () => {
  const b = seeded();
  b.apply({ id: 1, ts: 0, type: "run", runId: "r1", state: "started", entrypoint: "x" });
  b.apply({ id: 2, ts: 1, runId: "r1", type: "db", resource: "db.orders", table: "orders", op: "insert", pk: "o3", row: { id: "o3", status: "new" } });
  const ch = b.apply({ id: 3, ts: 2, runId: "r1", type: "db", resource: "db.orders", table: "orders", op: "update", pk: "o1", row: { id: "o1", status: "refunded" }, changed: ["status"] });
  assert.deepEqual(ch.was, { status: "paid" });
  b.apply({ id: 4, ts: 3, type: "run", runId: "r1", state: "finished" });
  const t = b.db("db.orders").tables.get("orders");
  assert.deepEqual(t.rows.map((r) => [r.row.id, r.mark]), [["o3", "new"], ["o1", "chg"], ["o2", ""]]);
  assert.deepEqual(b.dbTotals("db.orders"), { ins: 1, upd: 1, del: 0 });
  assert.equal(b.run.rows, 2);

  b.apply({ id: 5, ts: 4, type: "run", runId: "r2", state: "started" });
  assert.ok(t.rows.every((r) => r.mark === ""));
  assert.deepEqual(b.dbTotals("db.orders"), { ins: 0, upd: 0, del: 0 });
});

test("an insert that the table snapshot already shows is not added twice", () => {
  const b = seeded();
  assert.equal(b.apply({ id: 1, ts: 1, type: "db", resource: "db.orders", table: "orders", op: "insert", row: { id: "o1", status: "paid" } }), null);
  assert.equal(b.db("db.orders").tables.get("orders").rows.length, 2);
});

test("a deleted row leaves the table", () => {
  const b = seeded();
  b.apply({ id: 1, ts: 1, type: "db", resource: "db.orders", table: "orders", op: "delete", pk: "o2", row: { id: "o2" } });
  assert.deepEqual(b.db("db.orders").tables.get("orders").rows.map((r) => r.row.id), ["o1"]);
});

test("a queue message is kept with its content after it has left", () => {
  const b = seeded();
  const base = { type: "queue", resource: "queue.jobs", messageId: "m1" };
  b.apply({ ...base, id: 1, ts: 100, state: "arrived", body: { type: "Job", n: 1 }, attributes: { SentBy: "api" } });
  assert.deepEqual(b.queueStats("queue.jobs"), { inQueue: 1, inFlight: 0, dead: 0, total: 1 });
  b.apply({ ...base, id: 2, ts: 102, state: "received" });
  b.apply({ ...base, id: 3, ts: 103, state: "deleted" });
  const [m] = b.messages("queue.jobs");
  assert.equal(m.state, "deleted");
  assert.equal(m.name, "Job");
  assert.deepEqual(m.body, { type: "Job", n: 1 });
  assert.equal(m.at.received - m.at.arrived, 2);
  assert.deepEqual(b.queueStats("queue.jobs"), { inQueue: 0, inFlight: 0, dead: 0, total: 1 });
});

test("queue events replayed out of order still end in the last state", () => {
  const b = seeded();
  const base = { type: "queue", resource: "queue.jobs", messageId: "m1" };
  b.apply({ ...base, id: 3, ts: 103, state: "deleted" });
  b.apply({ ...base, id: 1, ts: 100, state: "arrived", body: { type: "Job" } });
  assert.equal(b.messages("queue.jobs")[0].state, "deleted");
});

test("the run path gets one step per hop, like the mock-up", () => {
  const b = seeded();
  const r = { runId: "r1" };
  const evs = [
    { type: "run", state: "started" },
    { type: "log", service: "api", raw: "POST" },
    { type: "log", service: "api", raw: "more" },
    { type: "db", resource: "db.orders", table: "orders", op: "update", row: { id: "o1", status: "x" }, changed: ["status"] },
    { type: "log", service: "api", raw: "enqueue" },
    { type: "queue", resource: "queue.jobs", messageId: "m", state: "arrived", body: {} },
    { type: "queue", resource: "queue.jobs", messageId: "m", state: "received" },
    { type: "log", service: "worker", raw: "got it" },
    { type: "queue", resource: "queue.jobs", messageId: "m", state: "deleted" },
    { type: "stub", name: "payments" },
    { type: "db", resource: "db.orders", table: "orders", op: "update", row: { id: "o2", status: "y" }, changed: ["status"] },
    { type: "queue", resource: "topic.events", messageId: "t", state: "arrived", body: { event: "done" } },
  ];
  evs.forEach((e, i) => b.apply({ ...r, ...e, id: i + 1, ts: i * 10 }));
  assert.deepEqual(b.run.steps.map((s) => s.label), ["api", "orders · orders", "jobs", "worker", "payments stub", "orders · orders", "events"]);
  assert.equal(b.run.msgs, 2);
});

test("a run seen only from history shows updated rows as changed", () => {
  const b = new Board(env);
  b.apply({ id: 1, ts: 0, type: "run", runId: "r1", state: "started" });
  b.apply({ id: 2, ts: 1, runId: "r1", type: "db", resource: "db.orders", table: "orders", op: "update", pk: "o1", row: { id: "o1", status: "refunded" }, changed: ["status"] });
  const t = b.db("db.orders").tables.get("orders");
  assert.equal(t.rows[0].mark, "chg");
  assert.equal(t.upd, 1);
});

test("an HTTP run's path starts at the service it enters, even when that service calls out before it logs", () => {
  const b = new Board(env);
  b.setEntrypoints([{ id: "create", kind: "http", service: "api" }, { id: "jobs", kind: "sqs", queue: "queue.jobs" }]);
  b.apply({ id: 1, type: "run", runId: "r1", state: "started", entrypoint: "create", ts: 1000 });
  const ch = b.apply({ id: 2, type: "stub", runId: "r1", name: "payments", request: {}, response: {}, ts: 1010 });
  b.apply({ id: 3, type: "log", runId: "r1", service: "api", level: "info", message: "placed", fields: {}, raw: "placed", format: "text", ts: 1020 });
  assert.deepEqual(b.run.steps.map((s) => s.label), ["api", "payments stub"]);
  assert.equal(ch.step.label, "payments stub");
  b.apply({ id: 4, type: "run", runId: "r2", state: "started", entrypoint: "jobs", ts: 2000 });
  assert.deepEqual(b.run.steps, []);
});
