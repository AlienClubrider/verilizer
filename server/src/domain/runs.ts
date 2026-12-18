// Runs: one per send. Events that carry a run id belong to it; others belong to the newest open run.
// A run stays open until nothing has happened for `quietMs` after its response (or `maxMs` in total).
import type { Stored } from './events.js';

export interface RunRecord {
  runId: string;
  entrypoint: string;
  state: 'started' | 'finished';
  startedAt: number;
  finishedAt?: number;
  request: unknown;
  response?: unknown;
}

interface Open { run: RunRecord; lastActivity: number; responded: boolean }

export class RunTracker {
  private runs: RunRecord[] = [];
  private open = new Map<string, Open>();
  private seq = 0;
  constructor(private readonly quietMs = 1500, private readonly maxMs = 30000, private readonly now: () => number = Date.now) {}

  start(entrypoint: string, request: unknown): RunRecord {
    const t = this.now();
    const run: RunRecord = { runId: `r${t.toString(36)}${(++this.seq).toString(36)}`, entrypoint, state: 'started', startedAt: t, request };
    this.runs.push(run);
    if (this.runs.length > 500) this.runs.shift();
    this.open.set(run.runId, { run, lastActivity: t, responded: false });
    return run;
  }

  responded(runId: string, response: unknown): void {
    const o = this.open.get(runId);
    const run = o?.run ?? this.get(runId);
    if (run) run.response = response;
    if (o) { o.responded = true; o.lastActivity = this.now(); }
  }

  /** The run an event belongs to: its own runId if known and real, else the newest open run. Marks activity. */
  attribute(runId: string | undefined): string | undefined {
    const t = this.now();
    if (runId && this.get(runId)) {
      const o = this.open.get(runId);
      if (o) o.lastActivity = t;
      return runId;
    }
    let newest: Open | undefined;
    for (const o of this.open.values()) if (!newest || o.run.startedAt >= newest.run.startedAt) newest = o;
    if (!newest) return undefined;
    newest.lastActivity = t;
    return newest.run.runId;
  }

  /** Close runs that went quiet; returns the ones that just finished. */
  sweep(): RunRecord[] {
    const t = this.now();
    const done: RunRecord[] = [];
    for (const [id, o] of this.open) {
      const quiet = o.responded && t - o.lastActivity >= this.quietMs;
      if (quiet || t - o.run.startedAt >= this.maxMs) {
        o.run.state = 'finished';
        o.run.finishedAt = t;
        this.open.delete(id);
        done.push(o.run);
      }
    }
    return done;
  }

  get(runId: string): RunRecord | undefined {
    return this.runs.find((r) => r.runId === runId);
  }

  list(): RunRecord[] {
    return [...this.runs];
  }

  clear(): void {
    this.runs = [];
    this.open.clear();
  }
}

export function runSummary(r: RunRecord) {
  return { runId: r.runId, entrypoint: r.entrypoint, state: r.state, startedAt: r.startedAt, ...(r.finishedAt ? { finishedAt: r.finishedAt } : {}) };
}

export function runDetail(r: RunRecord, events: Stored[]) {
  return { ...runSummary(r), request: r.request, ...(r.response !== undefined ? { response: r.response } : {}), events };
}
