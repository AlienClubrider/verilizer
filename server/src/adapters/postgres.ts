// Watches one floci Postgres database: a row trigger on every table sends each insert/update/delete through
// LISTEN/NOTIFY. Tables created later (by the app's own migrations) get the trigger within a second.
// floci's master user is not a superuser (like real RDS), so no event triggers: new tables are found by polling.
import pg from 'pg';
import { changedColumns } from '../domain/events.js';

export interface RowChange {
  table: string;
  op: 'insert' | 'update' | 'delete';
  pk: Record<string, unknown>;
  row: Record<string, unknown>;
  changed: string[];
}

export interface DbConn { host: string; port: number; user: string; password: string; database: string }

const CHANNEL = 'verilizer_rows';
const FN = 'verilizer_capture';

const CAPTURE_FN = `
CREATE OR REPLACE FUNCTION ${FN}() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  payload text;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
BEGIN
  IF current_setting('verilizer.quiet', true) = 'on' THEN RETURN NULL; END IF;
  payload := jsonb_build_object('s', TG_TABLE_SCHEMA, 't', TG_TABLE_NAME, 'op', lower(TG_OP), 'new', n, 'old', o)::text;
  IF octet_length(payload) > 7800 THEN
    -- NOTIFY payloads stop at 8000 bytes: shorten long text values, then drop the old row if still too big
    n := (SELECT jsonb_object_agg(key, CASE WHEN jsonb_typeof(value) = 'string' AND length(value #>> '{}') > 120
          THEN to_jsonb(left(value #>> '{}', 120) || '…') ELSE value END) FROM jsonb_each(coalesce(n, o)));
    payload := jsonb_build_object('s', TG_TABLE_SCHEMA, 't', TG_TABLE_NAME, 'op', lower(TG_OP), 'new', CASE WHEN TG_OP <> 'DELETE' THEN n END,
      'old', CASE WHEN TG_OP = 'DELETE' THEN n END, 'cut', true)::text;
    IF octet_length(payload) > 7800 THEN
      payload := jsonb_build_object('s', TG_TABLE_SCHEMA, 't', TG_TABLE_NAME, 'op', lower(TG_OP), 'cut', true)::text;
    END IF;
  END IF;
  PERFORM pg_notify('${CHANNEL}', payload);
  RETURN NULL;
END $fn$;`;

const USER_TABLES = `
SELECT n.nspname AS schema, c.relname AS name,
       EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = '${FN}') AS watched
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_%'
ORDER BY 1, 2`;

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const qualified = (schema: string, table: string) => `${ident(schema)}.${ident(table)}`;
/** Tables in schema public are named plainly; others as schema.table. */
export const tableLabel = (schema: string, table: string) => (schema === 'public' ? table : `${schema}.${table}`);

export class DbWatcher {
  private listener: pg.Client | null = null;
  private pool: pg.Pool;
  private poll: NodeJS.Timeout | null = null;
  private stopped = false;
  private pkCache = new Map<string, string[]>();

  constructor(readonly conn: DbConn, private readonly onChange: (c: RowChange) => void, private readonly onError: (msg: string) => void) {
    this.pool = new pg.Pool({ ...conn, max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000 });
    this.pool.on('error', () => { /* idle client dropped; next query reconnects */ });
  }

  async start(): Promise<void> {
    await this.pool.query(CAPTURE_FN);
    await this.listen();
    await this.attachTriggers();
    this.poll = setInterval(() => { this.attachTriggers().catch((e) => this.onError(`could not watch new tables: ${(e as Error).message}`)); }, 1000);
  }

  private async listen(): Promise<void> {
    const c = new pg.Client({ ...this.conn, connectionTimeoutMillis: 10000 });
    c.on('error', () => this.relisten());
    c.on('end', () => this.relisten());
    c.on('notification', (m) => { if (m.channel === CHANNEL && m.payload) this.handle(m.payload).catch(() => {}); });
    await c.connect();
    await c.query(`LISTEN ${CHANNEL}`);
    this.listener = c;
  }

  private relisten(): void {
    if (this.stopped) return;
    this.listener = null;
    setTimeout(() => { if (!this.stopped && !this.listener) this.listen().catch(() => this.relisten()); }, 1000);
  }

  async attachTriggers(): Promise<void> {
    const { rows } = await this.pool.query<{ schema: string; name: string; watched: boolean }>(USER_TABLES);
    for (const t of rows.filter((r) => !r.watched)) {
      try {
        await this.pool.query(`CREATE TRIGGER ${FN} AFTER INSERT OR UPDATE OR DELETE ON ${qualified(t.schema, t.name)} FOR EACH ROW EXECUTE FUNCTION ${FN}()`);
      } catch (e) {
        if (!/already exists/.test((e as Error).message)) throw e;
      }
    }
  }

  private async handle(payload: string): Promise<void> {
    const p = JSON.parse(payload) as { s: string; t: string; op: RowChange['op']; new?: Record<string, unknown> | null; old?: Record<string, unknown> | null };
    const pkCols = await this.primaryKey(p.s, p.t);
    const row = p.new ?? p.old ?? {};
    const pk = Object.fromEntries(pkCols.map((c) => [c, row[c]]));
    const changed = p.op === 'update' ? changedColumns(p.old ?? null, p.new ?? null) : Object.keys(row);
    this.onChange({ table: tableLabel(p.s, p.t), op: p.op, pk, row, changed });
  }

  private split(label: string): [string, string] {
    const i = label.indexOf('.');
    return i < 0 ? ['public', label] : [label.slice(0, i), label.slice(i + 1)];
  }

  async primaryKey(schema: string, table: string): Promise<string[]> {
    const key = `${schema}.${table}`;
    const hit = this.pkCache.get(key);
    if (hit) return hit;
    const { rows } = await this.pool.query<{ col: string }>(
      `SELECT a.attname AS col FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
       WHERE i.indrelid = $1::regclass AND i.indisprimary ORDER BY array_position(i.indkey, a.attnum)`, [qualified(schema, table)]);
    const cols = rows.map((r) => r.col);
    this.pkCache.set(key, cols);
    return cols;
  }

  async tables(): Promise<{ name: string; rows: number }[]> {
    const { rows } = await this.pool.query<{ schema: string; name: string }>(USER_TABLES);
    const out: { name: string; rows: number }[] = [];
    for (const t of rows) {
      const c = await this.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${qualified(t.schema, t.name)}`);
      out.push({ name: tableLabel(t.schema, t.name), rows: Number(c.rows[0].n) });
    }
    return out;
  }

  private async columns(schema: string, table: string): Promise<{ name: string; type: string }[]> {
    const { rows } = await this.pool.query<{ name: string; type: string }>(
      `SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`, [schema, table]);
    return rows;
  }

  /** Rows as JSON (same value shapes as the db events), newest first by primary key. */
  async rows(label: string, limit = 100): Promise<{ columns: { name: string; type: string }[]; pk: string[]; rows: Record<string, unknown>[] } | null> {
    const [schema, table] = this.split(label);
    const columns = await this.columns(schema, table);
    if (!columns.length) return null;
    this.pkCache.delete(`${schema}.${table}`);
    const pk = await this.primaryKey(schema, table);
    const order = pk.length ? `ORDER BY ${pk.map((c) => `t.${ident(c)} DESC`).join(', ')}` : '';
    const { rows } = await this.pool.query<{ r: Record<string, unknown> }>(`SELECT to_jsonb(t) AS r FROM ${qualified(schema, table)} t ${order} LIMIT $1`, [Math.max(1, Math.min(limit, 1000))]);
    return { columns, pk, rows: rows.map((x) => x.r) };
  }

  async countRows(label: string, where?: Record<string, unknown>): Promise<number> {
    const [schema, table] = this.split(label);
    const columns = new Set((await this.columns(schema, table)).map((c) => c.name));
    if (!columns.size) throw new Error(`there is no table ${label}`);
    const conds: string[] = [];
    const vals: string[] = [];
    for (const [k, v] of Object.entries(where ?? {})) {
      if (!columns.has(k)) throw new Error(`table ${label} has no column ${k}`);
      if (v === null) conds.push(`t.${ident(k)} IS NULL`);
      else { vals.push(typeof v === 'object' ? JSON.stringify(v) : String(v)); conds.push(`t.${ident(k)}::text = $${vals.length}`); }
    }
    const { rows } = await this.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${qualified(schema, table)} t${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''}`, vals);
    return Number(rows[0].n);
  }

  /** Run SQL without producing db events (seed, reset). */
  async quietly(sql: string): Promise<void> {
    const c = await this.pool.connect();
    try {
      await c.query(`SET verilizer.quiet = 'on'`);
      await c.query(sql);
    } finally {
      try { await c.query(`RESET verilizer.quiet`); } catch { /* connection gone */ }
      c.release();
    }
  }

  /** Empty every table (identities restart), then run the seed again. */
  async reset(seedSql?: string): Promise<void> {
    const { rows } = await this.pool.query<{ schema: string; name: string }>(USER_TABLES);
    if (rows.length) await this.quietly(`TRUNCATE ${rows.map((r) => qualified(r.schema, r.name)).join(', ')} RESTART IDENTITY CASCADE`);
    if (seedSql?.trim()) await this.quietly(seedSql);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.poll) clearInterval(this.poll);
    const l = this.listener;
    this.listener = null;
    await Promise.race([Promise.allSettled([l?.end(), this.pool.end()]), new Promise((r) => setTimeout(r, 2000))]);
  }
}

