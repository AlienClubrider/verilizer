// Shapes from docs/CONTRACT.md ("HTTP API" and "Response shapes").

export interface Repo { id: string; name: string; path: string }
export interface Branch { name: string; default: boolean; changed: number }
export interface Env {
  id: string; repo: string; branch: string;
  status: "starting" | "ready" | "failed" | "stopped";
  error?: string;
  services: Array<{ name: string; status: string; port?: number; reason?: string }>;
  resources: Array<{ name: string; type: string; status: string; producers?: string[]; consumers?: string[]; subscribers?: string[] }>;
}
export interface Preset { name: string; headers?: Record<string, string>; body?: unknown }
export interface EntryPoint {
  id: string; kind: string; service?: string; queue?: string; topic?: string; method?: string; path?: string; source?: string;
  presets: Preset[];
}
export interface SendResult { runId: string; response?: { status: number; headers?: Record<string, string>; body?: unknown; ms?: number } }
export interface VerilizerEvent { id?: number; ts?: number; runId?: string; type: string; [k: string]: unknown }
export interface Run {
  runId: string; entrypoint: string; state: string; startedAt?: number; finishedAt?: number;
  request?: unknown; response?: SendResult["response"]; events?: VerilizerEvent[];
}
export interface DbTable { columns: Array<{ name: string; type: string }>; pk: string[]; rows: Array<Record<string, unknown>> }
export interface QueueView { depth: number; history: VerilizerEvent[] }
export interface ScenarioRun { pass: boolean; steps: Array<{ ok: boolean; detail?: string }> }
