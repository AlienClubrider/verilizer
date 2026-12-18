// The board: everything the grid shows for one environment, built from the
// contract's events. Pure state, no DOM, no network. Applying the same event
// twice changes nothing, so a replay after a dropped stream adds no duplicates.

import { toMs, messageName } from "./format.js";

const LOG_CAP = 1000;

/** "db.orders" -> "orders"; names without a known prefix stay as they are. */
export const shortName = (name) => String(name).replace(/^(db|queue|topic|bucket|cache)\./, "");

/** The key of a row from its primary key columns (falls back to the event's pk). */
function rowKey(pk, row, fallback) {
  if (pk && pk.length && row && pk.every((c) => c in row)) return JSON.stringify(pk.map((c) => row[c]));
  if (fallback !== undefined && fallback !== null) {
    if (typeof fallback === "object" && !Array.isArray(fallback)) return JSON.stringify(Object.values(fallback));
    return JSON.stringify(Array.isArray(fallback) ? fallback : [fallback]);
  }
  return JSON.stringify(row);
}

export class Board {
  /**
   * @param {{services?: any[], resources?: any[]}} env
   */
  constructor(env = {}) {
    this.seen = new Set();
    /** @type {Map<string, string>} http entry point id -> the service it enters */
    this.entryService = new Map();
    /** @type {Map<string, {name:string, status:string, port?:number, reason?:string}>} */
    this.services = new Map();
    /** @type {Map<string, {name:string, type:string, status:string, producers?:string[], consumers?:string[], subscribers?:string[]}>} */
    this.resources = new Map();
    /** @type {Map<string, any[]>} service -> log entries, oldest first */
    this.logs = new Map();
    /** @type {Map<string, {tables: Map<string, any>, order: string[]}>} */
    this.dbs = new Map();
    /** @type {Map<string, Map<string, any>>} queue/topic -> messageId -> message */
    this.queues = new Map();
    /** @type {any[]} */
    this.stubs = [];
    this.run = null;
    this.setEnv(env);
  }

  setEnv(env) {
    for (const s of env.services || []) {
      this.services.set(s.name, { ...this.services.get(s.name), ...s });
      if (!this.logs.has(s.name)) this.logs.set(s.name, []);
    }
    for (const r of env.resources || []) {
      this.resources.set(r.name, { ...this.resources.get(r.name), ...r });
      if (r.type === "postgres" || r.type === "mysql" || r.type === "dynamodb") this.db(r.name);
      if (r.type === "sqs" || r.type === "sns") this.queue(r.name);
    }
  }

  db(name) {
    if (!this.dbs.has(name)) this.dbs.set(name, { tables: new Map(), order: [] });
    return this.dbs.get(name);
  }

  queue(name) {
    if (!this.queues.has(name)) this.queues.set(name, new Map());
    return this.queues.get(name);
  }

  table(dbName, tableName) {
    const db = this.db(dbName);
    if (!db.tables.has(tableName)) {
      db.tables.set(tableName, { name: tableName, columns: [], pk: [], rows: [], loaded: false, ins: 0, upd: 0, del: 0 });
      db.order.push(tableName);
    }
    return db.tables.get(tableName);
  }

  /** Table names from GET .../tables (strings or {name}). */
  setTableNames(dbName, names) {
    for (const n of names) this.table(dbName, typeof n === "string" ? n : n.name);
  }

  /** Rows from GET .../tables/:table. Keeps this run's marks on rows that are still there. */
  loadTable(dbName, tableName, { columns, pk, rows }) {
    const t = this.table(dbName, tableName);
    const marks = new Map(t.rows.map((r) => [r.key, r]));
    t.columns = columns || [];
    t.pk = pk || [];
    t.rows = (rows || []).map((row) => {
      const key = rowKey(t.pk, row);
      const old = marks.get(key);
      return { key, row, mark: old ? old.mark : "", was: old ? old.was : {} };
    });
    t.loaded = true;
  }

  /** Log lines from GET /logs (oldest first or newest first; sorted here). */
  loadLogs(service, entries) {
    for (const e of [...entries].sort((a, b) => toMs(a.ts) - toMs(b.ts))) this.apply({ type: "log", service, ...e });
  }

  /** Queue history from GET /queues/:resource. */
  loadQueue(resource, history) {
    for (const e of history) this.apply({ type: "queue", resource, ...e });
  }

  /**
   * Apply one contract event.
   * @returns {null | {type:string, [k:string]:any}} what changed, or null for a duplicate or no-op
   */
  apply(ev) {
    if (!ev || !ev.type) return null;
    const dedupe = ev.id !== undefined && ev.id !== null ? `#${ev.id}` : null;
    if (dedupe) {
      if (this.seen.has(dedupe)) return null;
      this.seen.add(dedupe);
    }
    switch (ev.type) {
      case "run":
        return this.applyRun(ev);
      case "service":
        return this.applyService(ev);
      case "log":
        return this.applyLog(ev);
      case "db":
        return this.applyDb(ev);
      case "queue":
        return this.applyQueue(ev);
      case "stub":
        return this.applyStub(ev);
      default:
        return null;
    }
  }

  /** Entry points (contract item 3), so an HTTP run's path starts at the service it enters, even before it logs. */
  setEntrypoints(list) {
    this.entryService = new Map((list || []).filter((e) => e.kind === "http" && e.service).map((e) => [e.id, e.service]));
  }

  applyRun(ev) {
    if (ev.state === "started") {
      if (this.run && this.run.runId === ev.runId) return null;
      this.run = { runId: ev.runId, entrypoint: ev.entrypoint, startTs: toMs(ev.ts), endTs: null, steps: [], rows: 0, msgs: 0 };
      const svc = this.entryService.get(ev.entrypoint);
      if (svc) this.run.steps.push({ key: `svc:${svc}`, box: svc, label: svc, icon: "server", ms: 0 });
      for (const db of this.dbs.values())
        for (const t of db.tables.values()) {
          t.ins = t.upd = t.del = 0;
          for (const r of t.rows) {
            r.mark = "";
            r.was = {};
          }
        }
      return { type: "run", state: "started", run: this.run };
    }
    if (ev.state === "finished") {
      if (!this.run || this.run.runId !== ev.runId) {
        this.run = { runId: ev.runId, entrypoint: ev.entrypoint, startTs: toMs(ev.ts), endTs: null, steps: [], rows: 0, msgs: 0 };
      }
      if (this.run.endTs) return null;
      this.run.endTs = toMs(ev.ts);
      return { type: "run", state: "finished", run: this.run };
    }
    return null;
  }

  applyService(ev) {
    const prev = /** @type {any} */ (this.services.get(ev.name) || { name: ev.name });
    // The runner sends a new reason as `detail` (a build error, say); no detail keeps the last one.
    const reason = ev.detail ?? ev.reason ?? prev.reason;
    if (prev.status === ev.status && prev.reason === reason) return null;
    this.services.set(ev.name, { ...prev, status: ev.status, reason });
    if (!this.logs.has(ev.name)) this.logs.set(ev.name, []);
    return { type: "service", name: ev.name };
  }

  inRun(ev) {
    return this.run && !this.run.endTs && (ev.runId === undefined || ev.runId === null || ev.runId === this.run.runId);
  }

  /**
   * Adds a run-path step when the request moves to a new place. A service gets
   * one step per run (its later lines are the same hop); a resource gets a new
   * step each time the request comes back to it.
   */
  step(ev, key, box, label, icon, once = false) {
    if (!this.inRun(ev)) return null;
    const steps = this.run.steps;
    if (steps.length && steps[steps.length - 1].box === box && box !== null) return null;
    if (steps.length && steps[steps.length - 1].key === key) return null;
    if (once && steps.some((s) => s.key === key)) return null;
    const s = { key, box, label, icon, ms: Math.max(0, toMs(ev.ts) - this.run.startTs) };
    steps.push(s);
    return s;
  }

  applyLog(ev) {
    const list = this.logs.get(ev.service) || [];
    if (!this.logs.has(ev.service)) this.logs.set(ev.service, list);
    if (ev.id === undefined || ev.id === null) {
      const k = `${toMs(ev.ts)}|${ev.service}|${ev.raw ?? ev.message}`;
      if (this.seen.has(k)) return null;
      this.seen.add(k);
    }
    const entry = { ...ev, ts: toMs(ev.ts) };
    // Keep order by time even when a replay delivers an older line late.
    let i = list.length;
    while (i > 0 && list[i - 1].ts > entry.ts) i--;
    list.splice(i, 0, entry);
    if (list.length > LOG_CAP) list.splice(0, list.length - LOG_CAP);
    const step = this.step(ev, `svc:${ev.service}`, ev.service, ev.service, "server", true);
    return { type: "log", service: ev.service, entry, step };
  }

  applyDb(ev) {
    const t = this.table(ev.resource, ev.table);
    const row = ev.row || {};
    if (!t.columns.length && row) t.columns = Object.keys(row).map((name) => ({ name, type: "" }));
    else for (const c of Object.keys(row)) if (!t.columns.some((x) => x.name === c)) t.columns.push({ name: c, type: "" });
    const key = rowKey(t.pk, row, ev.pk);
    const i = t.rows.findIndex((r) => r.key === key);
    const counted = this.inRun(ev);
    let change;
    if (ev.op === "delete") {
      if (i < 0) return null;
      t.rows.splice(i, 1);
      if (counted) t.del++;
      change = { op: "delete", key };
    } else if (ev.op === "insert") {
      if (i >= 0) return null; // already shown (snapshot raced the event)
      t.rows.unshift({ key, row, mark: counted ? "new" : "", was: {} });
      if (counted) t.ins++;
      change = { op: "insert", key };
    } else if (i < 0) {
      // An update to a row we never loaded (a run replayed from history): show it as changed.
      t.rows.unshift({ key, row, mark: counted ? "chg" : "", was: {} });
      if (counted) t.upd++;
      change = { op: "update", key, changed: ev.changed || [], was: {} };
    } else {
      const r = t.rows[i];
      const changed = ev.changed && ev.changed.length ? ev.changed : Object.keys(row).filter((c) => r.row[c] !== row[c]);
      const was = {};
      for (const c of changed) was[c] = r.row[c];
      if (changed.every((c) => JSON.stringify(r.row[c]) === JSON.stringify(row[c]))) return null;
      r.row = { ...r.row, ...row };
      if (counted) {
        if (r.mark !== "new") r.mark = "chg";
        Object.assign(r.was, Object.fromEntries(Object.entries(was).filter(([c]) => !(c in r.was))));
        t.upd++;
      }
      change = { op: "update", key, changed, was };
    }
    if (counted) this.run.rows++;
    const step = this.step(ev, `db:${ev.resource}`, ev.resource, `${shortName(ev.resource)} · ${ev.table}`, "db");
    return { type: "db", resource: ev.resource, table: ev.table, ...change, step };
  }

  applyQueue(ev) {
    const q = this.queue(ev.resource);
    let m = q.get(ev.messageId);
    const ts = toMs(ev.ts);
    if (!m) {
      m = { messageId: ev.messageId, body: ev.body, attributes: ev.attributes || {}, state: null, at: {}, runId: ev.runId };
      q.set(ev.messageId, m);
    }
    if (m.at[ev.state]) return null;
    m.at[ev.state] = ts;
    if (ev.body !== undefined && m.body === undefined) m.body = ev.body;
    if (ev.attributes) m.attributes = { ...m.attributes, ...ev.attributes };
    const rank = { arrived: 0, received: 1, deleted: 2, dead: 2 };
    if (m.state === null || rank[ev.state] >= rank[m.state]) m.state = ev.state;
    m.name = messageName(m.body, m.attributes);
    m.firstTs = Math.min(...Object.values(m.at));
    if (ev.state === "arrived" && this.inRun(ev)) this.run.msgs++;
    const step = ev.state === "arrived" ? this.step(ev, `q:${ev.resource}`, ev.resource, shortName(ev.resource), this.isTopic(ev.resource) ? "radio" : "inbox") : null;
    return { type: "queue", resource: ev.resource, state: ev.state, message: m, step };
  }

  applyStub(ev) {
    this.stubs.push(ev);
    const step = this.step(ev, `stub:${ev.name}`, null, `${ev.name} stub`, "globe");
    return { type: "stub", name: ev.name, step };
  }

  isTopic(resource) {
    const r = this.resources.get(resource);
    return r ? r.type === "sns" : /^topic\./.test(resource);
  }

  /** Messages of a queue or topic, newest first. */
  messages(resource) {
    return [...(this.queues.get(resource) || new Map()).values()].sort((a, b) => b.firstTs - a.firstTs);
  }

  /** Counts for a queue box. */
  queueStats(resource) {
    const s = { inQueue: 0, inFlight: 0, dead: 0, total: 0 };
    for (const m of (this.queues.get(resource) || new Map()).values()) {
      s.total++;
      if (m.state === "arrived") s.inQueue++;
      else if (m.state === "received") s.inFlight++;
      else if (m.state === "dead") s.dead++;
    }
    return s;
  }

  /** Inserted / updated totals across one database for the current run. */
  dbTotals(dbName) {
    const t = { ins: 0, upd: 0, del: 0 };
    for (const tb of this.db(dbName).tables.values()) {
      t.ins += tb.ins;
      t.upd += tb.upd;
      t.del += tb.del;
    }
    return t;
  }
}
