// wiz_* tools: temporary tests and Wizualizer runs, over the Verilizer server's API (the server keeps them, never the repo).
import { existsSync } from "node:fs";
import type { VerilizerApi } from "../api/client.js";
import { currentBranch, repoRootOf } from "../changes/changes.js";
import { findRepo } from "../env/ops.js";
import type { Repo } from "../env/types.js";

const enc = encodeURIComponent;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type LineState = "ran" | "not_run" | "import_time" | "neutral";
interface TestResult { id: string; file: string; outcome: string; message?: string; html?: string; focus?: string; lines?: Record<string, Record<string, LineState>> }
export interface WizRun {
  id: string; repo: string; branch: string; base: string; head?: string; state: "running" | "finished" | "failed"; error?: string;
  startedAt: number; finishedAt?: number; changedFiles: string[]; testFiles: string[]; tests: TestResult[];
  toolchains?: Array<{ dir: string; text: string }>;
  summary: { tests: number; passed: number; failed: number; changedLines: { ran: number; notRun: number; measured: number } };
}

export interface RepoBranch { repo: string; branch?: string }

async function target(api: VerilizerApi, a: RepoBranch): Promise<{ repo: Repo; branch: string }> {
  const repo = await findRepo(api, a.repo, existsSync(a.repo));
  if (a.branch) return { repo, branch: a.branch };
  const path = existsSync(a.repo) ? a.repo : repo.path;
  return { repo, branch: currentBranch(repoRootOf(path)) };
}

export async function wizAddTest(api: VerilizerApi, a: RepoBranch & { path: string; content: string }) {
  const t = await target(api, a);
  const saved = await api.put<{ path: string; language: string; replaced: boolean }>(`/api/repos/${enc(t.repo.id)}/wizualizer/tests`, { branch: t.branch, path: a.path, content: a.content });
  const all = await api.get<Array<{ path: string }>>(`/api/repos/${enc(t.repo.id)}/wizualizer/tests?branch=${enc(t.branch)}`);
  return {
    saved: saved.path, language: saved.language, replaced: saved.replaced, branch: t.branch,
    temporaryTests: all.map((x) => x.path),
    note: "Kept by the Verilizer server, outside the repo: it is copied into a throwaway checkout of the branch only while wiz_run records it.",
  };
}

export async function wizRemoveTest(api: VerilizerApi, a: RepoBranch & { path: string }) {
  const t = await target(api, a);
  await api.del(`/api/repos/${enc(t.repo.id)}/wizualizer/tests?branch=${enc(t.branch)}&path=${enc(a.path)}`);
  const all = await api.get<Array<{ path: string }>>(`/api/repos/${enc(t.repo.id)}/wizualizer/tests?branch=${enc(t.branch)}`);
  return { removed: a.path, branch: t.branch, temporaryTests: all.map((x) => x.path) };
}

export async function wizRun(api: VerilizerApi, a: RepoBranch & { tests?: string[]; base?: string; wait?: boolean; timeoutSec?: number; pollMs?: number }) {
  const t = await target(api, a);
  let run = await api.post<WizRun>(`/api/repos/${enc(t.repo.id)}/wizualizer/runs`, { branch: t.branch, ...(a.tests?.length ? { tests: a.tests } : {}), ...(a.base ? { base: a.base } : {}) });
  if (a.wait !== false) {
    const deadline = Date.now() + (a.timeoutSec ?? 900) * 1000;
    while (run.state === "running" && Date.now() < deadline) {
      await sleep(a.pollMs ?? 2000);
      run = await api.get<WizRun>(`/api/repos/${enc(t.repo.id)}/wizualizer/runs/${enc(run.id)}`);
    }
  }
  return describeRun(api, t.repo, run);
}

export async function wizResult(api: VerilizerApi, a: RepoBranch & { run?: string }) {
  const t = await target(api, a);
  let id = a.run;
  if (!id) {
    const runs = await api.get<WizRun[]>(`/api/repos/${enc(t.repo.id)}/wizualizer/runs?branch=${enc(t.branch)}`);
    if (!runs.length) throw new Error(`There are no Wizualizer runs for ${t.branch} yet. Add tests with wiz_add_test, then wiz_run.`);
    id = runs[0].id;
  }
  return describeRun(api, t.repo, await api.get<WizRun>(`/api/repos/${enc(t.repo.id)}/wizualizer/runs/${enc(id)}`));
}

/** A run as an agent needs it: outcome per test, which changed lines ran, and which no test reached. */
export function describeRun(api: VerilizerApi, repo: Repo, run: WizRun) {
  const lineSets = (byLine: Record<string, LineState> = {}) => {
    const pick = (st: LineState) => Object.entries(byLine).filter(([, s]) => s === st).map(([n]) => Number(n)).sort((x, y) => x - y);
    return { ran: pick("ran"), notRun: pick("not_run") };
  };
  const ranAnywhere = new Set<string>();
  for (const t of run.tests) for (const [f, b] of Object.entries(t.lines ?? {})) for (const [n, s] of Object.entries(b)) if (s === "ran") ranAnywhere.add(`${f}:${n}`);
  const notRun: Record<string, number[]> = {};
  for (const t of run.tests) for (const [f, b] of Object.entries(t.lines ?? {})) for (const [n, s] of Object.entries(b)) {
    if (s !== "not_run" || ranAnywhere.has(`${f}:${n}`)) continue;
    if (!(notRun[f] ??= []).includes(Number(n))) notRun[f].push(Number(n));
  }
  Object.values(notRun).forEach((l) => l.sort((x, y) => x - y));
  const s = run.summary;
  return {
    run: run.id, branch: run.branch, base: run.base, head: run.head, state: run.state, ...(run.error ? { error: run.error } : {}),
    summary: `${s.passed} of ${s.tests} test${s.tests === 1 ? "" : "s"} passed; ${s.changedLines.ran} of ${s.changedLines.measured} changed lines ran.`,
    changedFiles: run.changedFiles,
    ...(run.toolchains?.length ? { javaToolchain: run.toolchains.map((t) => `${t.dir}: ${t.text}`) } : {}),
    tests: run.tests.map((t) => ({
      id: t.id, file: t.file, outcome: t.outcome,
      ...(t.message ? { message: t.message.length > 600 ? `${t.message.slice(0, 600)}…` : t.message } : {}),
      ...(t.focus ? { functionUnderTest: t.focus } : {}),
      changedLines: Object.fromEntries(Object.entries(t.lines ?? {}).map(([f, b]) => [f, lineSets(b)])),
    })),
    changedLinesNoTestRan: notRun,
    screen: `${api.baseUrl}/#wizualizer (repo ${repo.id}, branch ${run.branch})`,
    ...(run.state === "running" ? { hint: "Still recording; call wiz_result again in a bit." } : {}),
  };
}
