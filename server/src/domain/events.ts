// Live events of one environment: numbered, kept for replay (SSE Last-Event-ID) and run history.
import type { LogFormat } from './logline.js';

interface Base { id?: number; ts: number; runId?: string }
export type QueueState = 'arrived' | 'received' | 'deleted' | 'dead';
export type VerilizerEvent = Base & (
  | { type: 'service'; name: string; status: string; detail?: string }
  // beyond the contract: the env as a whole, and a resource warning (screens that don't know them ignore them)
  | { type: 'env'; status: string; detail?: string }
  | { type: 'resource'; name: string; status: string; detail?: string }
  | { type: 'log'; service: string; level: string; message: string; fields: Record<string, unknown>; raw: string; format: LogFormat }
  | { type: 'db'; resource: string; table: string; op: 'insert' | 'update' | 'delete'; pk: Record<string, unknown>; row: Record<string, unknown>; changed: string[] }
  | { type: 'queue'; resource: string; messageId: string; state: QueueState; body: unknown; attributes: Record<string, string>; by?: string }
  | { type: 'stub'; name: string; request: unknown; response: unknown }
  | { type: 'run'; runId: string; state: 'started' | 'finished'; entrypoint: string }
);
export type NewEvent = VerilizerEvent extends infer E ? (E extends VerilizerEvent ? Omit<E, 'id' | 'ts'> & { ts?: number } : never) : never;
export type Stored = VerilizerEvent & { id: number };

export class EventLog {
  private items: Stored[] = [];
  private nextId = 1;
  private listeners = new Set<(e: Stored) => void>();
  constructor(private readonly capacity = 20000) {}

  push(e: NewEvent): Stored {
    const stored = { ...e, ts: e.ts ?? Date.now(), id: this.nextId++ } as Stored;
    this.items.push(stored);
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
    for (const l of this.listeners) {
      try { l(stored); } catch { /* a bad listener never stops others */ }
    }
    return stored;
  }

  /** Events with id greater than `afterId`, oldest first. */
  since(afterId: number): Stored[] {
    if (afterId <= 0) return [...this.items];
    const i = this.items.findIndex((e) => e.id > afterId);
    return i < 0 ? [] : this.items.slice(i);
  }

  filter(pred: (e: Stored) => boolean): Stored[] {
    return this.items.filter(pred);
  }

  subscribe(fn: (e: Stored) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  clear(): void {
    this.items = [];
  }

  get lastId(): number {
    return this.nextId - 1;
  }
}

/** Columns whose value differs between the old and the new row. */
export function changedColumns(oldRow: Record<string, unknown> | null, newRow: Record<string, unknown> | null): string[] {
  if (!oldRow) return Object.keys(newRow ?? {});
  if (!newRow) return Object.keys(oldRow);
  const keys = new Set([...Object.keys(oldRow), ...Object.keys(newRow)]);
  return [...keys].filter((k) => JSON.stringify(oldRow[k]) !== JSON.stringify(newRow[k]));
}
