// Scenarios: saved steps (send an entry point) with expected results, checked with pass/fail per step.
import { parse as parseYaml, stringify } from 'yaml';
import type { Stored } from './events.js';

export interface DbExpect { resource: string; table: string; where?: Record<string, unknown>; count?: number }
export interface QueueExpect { resource: string; state?: string; count?: number }
export interface LogExpect { service?: string; contains: string }
export interface Expect { status?: number; db?: DbExpect[]; queue?: QueueExpect[]; logs?: LogExpect[] }
export interface ScenarioStep {
  entrypoint: string;
  preset?: string;
  body?: unknown;
  headers?: Record<string, string>;
  method?: string;
  path?: string;
  expect?: Expect;
  timeoutMs?: number;
}
export interface Scenario { name: string; steps: ScenarioStep[] }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function scenarioFileName(name: string): string {
  return `${name}.yaml`;
}

export function validScenarioName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,80}$/.test(name) && !name.includes('..');
}

export function parseScenario(name: string, input: unknown): { ok: true; scenario: Scenario } | { ok: false; errors: string[] } {
  let raw = input;
  if (typeof input === 'string') {
    try { raw = parseYaml(input); } catch (e) { return { ok: false, errors: [`Scenario ${name} is not valid YAML: ${(e as Error).message.split('\n')[0]}`] }; }
  }
  const errors: string[] = [];
  if (!isObj(raw) || !Array.isArray(raw.steps) || raw.steps.length === 0) return { ok: false, errors: [`Scenario ${name} needs steps: a list with at least one step.`] };
  const steps: ScenarioStep[] = [];
  for (const [i, s] of raw.steps.entries()) {
    const at = `Scenario ${name} step ${i + 1}`;
    if (!isObj(s) || typeof s.entrypoint !== 'string') { errors.push(`${at} needs entrypoint (an entry point id).`); continue; }
    const ex = s.expect;
    if (ex !== undefined && !isObj(ex)) { errors.push(`${at}: expect must be a mapping with status, db, queue or logs.`); continue; }
    const expect: Expect = {};
    if (isObj(ex)) {
      for (const k of Object.keys(ex)) if (!['status', 'db', 'queue', 'logs'].includes(k)) errors.push(`${at}: expect.${k} is not known; use status, db, queue or logs.`);
      if (ex.status !== undefined) { if (typeof ex.status === 'number') expect.status = ex.status; else errors.push(`${at}: expect.status must be a number.`); }
      if (ex.db !== undefined) {
        if (!Array.isArray(ex.db) || ex.db.some((d) => !isObj(d) || typeof d.resource !== 'string' || typeof d.table !== 'string')) errors.push(`${at}: expect.db must be a list of { resource, table, where?, count? }.`);
        else expect.db = ex.db as DbExpect[];
      }
      if (ex.queue !== undefined) {
        if (!Array.isArray(ex.queue) || ex.queue.some((d) => !isObj(d) || typeof d.resource !== 'string')) errors.push(`${at}: expect.queue must be a list of { resource, state?, count? }.`);
        else expect.queue = ex.queue as QueueExpect[];
      }
      if (ex.logs !== undefined) {
        if (!Array.isArray(ex.logs) || ex.logs.some((d) => !isObj(d) || typeof d.contains !== 'string')) errors.push(`${at}: expect.logs must be a list of { service?, contains }.`);
        else expect.logs = ex.logs as LogExpect[];
      }
    }
    steps.push({
      entrypoint: s.entrypoint, preset: s.preset as string | undefined, body: s.body, headers: s.headers as Record<string, string> | undefined,
      method: s.method as string | undefined, path: s.path as string | undefined, expect, timeoutMs: typeof s.timeoutMs === 'number' ? s.timeoutMs : undefined,
    });
  }
  return errors.length ? { ok: false, errors } : { ok: true, scenario: { name, steps } };
}

export function scenarioToYaml(s: Scenario): string {
  return stringify({ steps: s.steps });
}

export interface StepFacts {
  status?: number;
  events: Stored[];
  countRows: (resource: string, table: string, where?: Record<string, unknown>) => Promise<number>;
}

const countOk = (n: number, want?: number) => (want === undefined ? n >= 1 : n === want);
const wantText = (want?: number) => (want === undefined ? 'at least 1' : String(want));

/** Check one step's expectations against what happened. Returns the failures (empty = pass) and a short summary. */
export async function checkExpect(expect: Expect | undefined, facts: StepFacts): Promise<{ ok: boolean; detail: string }> {
  const fails: string[] = [];
  const passes: string[] = [];
  if (!expect) return { ok: true, detail: 'sent (nothing expected)' };
  if (expect.status !== undefined) {
    if (facts.status === expect.status) passes.push(`status ${facts.status}`);
    else fails.push(`expected status ${expect.status}, got ${facts.status ?? 'no response'}`);
  }
  for (const d of expect.db ?? []) {
    let n: number;
    try { n = await facts.countRows(d.resource, d.table, d.where); } catch (e) { fails.push(`${d.resource} ${d.table}: ${(e as Error).message}`); continue; }
    const what = `${d.table} rows${d.where ? ` where ${JSON.stringify(d.where)}` : ''}`;
    if (countOk(n, d.count)) passes.push(`${n} ${what}`);
    else fails.push(`expected ${wantText(d.count)} ${what}, found ${n}`);
  }
  for (const q of expect.queue ?? []) {
    const n = facts.events.filter((e) => e.type === 'queue' && e.resource === q.resource && (!q.state || e.state === q.state)).length;
    const what = `${q.state ?? 'any'} message(s) on ${q.resource}`;
    if (countOk(n, q.count)) passes.push(`${n} ${what}`);
    else fails.push(`expected ${wantText(q.count)} ${what}, saw ${n}`);
  }
  for (const l of expect.logs ?? []) {
    const hit = facts.events.some((e) => e.type === 'log' && (!l.service || e.service === l.service) && (e.message.includes(l.contains) || e.raw.includes(l.contains)));
    const what = `log${l.service ? ` from ${l.service}` : ''} containing "${l.contains}"`;
    if (hit) passes.push(what);
    else fails.push(`no ${what}`);
  }
  return fails.length ? { ok: false, detail: fails.join('; ') } : { ok: true, detail: passes.join('; ') || 'ok' };
}

/** SQL-free matcher used by db checks on already-fetched rows. */
export function rowMatches(row: Record<string, unknown>, where?: Record<string, unknown>): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, v]) => row[k] !== undefined && String(row[k]) === String(v));
}
