// Wizualizer runs: temporary tests an agent wrote for a branch's changes, and what Wizualizer recorded for them.
// Pure rules only: which paths may hold a temporary test, which listed test ids belong to it, and the run summary.

export type TestLanguage = 'python' | 'java';
export type Outcome = 'passed' | 'failed' | 'error' | 'skipped';
export type LineState = 'ran' | 'not_run' | 'import_time' | 'neutral';

export interface WizTestResult {
  id: string;
  file: string;               // repo-relative temporary test file
  outcome: Outcome;
  message?: string;
  html?: string;              // file name of Wizualizer's page in the run's out folder
  focus?: string;             // function under test, as Wizualizer picked it (file:line)
  lines: Record<string, Record<string, LineState>>; // repo-relative file -> line -> state (changed lines only)
  ms?: number;
}

export interface WizRunSummary {
  tests: number;
  passed: number;
  failed: number;              // failed + error
  changedLines: { ran: number; notRun: number; measured: number };
}

export interface WizRun {
  id: string;
  repo: string;
  branch: string;
  base: string;
  head?: string;
  state: 'running' | 'finished' | 'failed';
  error?: string;
  startedAt: number;
  finishedAt?: number;
  changedFiles: string[];      // code files the branch changed against base (tests excluded)
  testFiles: string[];
  /** Java only: the JDK and build tool each project folder was recorded with, in plain words. */
  toolchains?: Array<{ dir: string; text: string }>;
  tests: WizTestResult[];
  summary: WizRunSummary;
}

const PY_TEST = /(^|\/)(test_[^/]*|[^/]*_test)\.py$/;
const JAVA_TEST = /(^|\/)src\/test\/java\/(.+\/)?[A-Za-z_$][\w$]*(Test|Tests|IT)\.java$/;

export function testLanguage(file: string): TestLanguage | null {
  if (PY_TEST.test(file)) return 'python';
  if (JAVA_TEST.test(file)) return 'java';
  return null;
}

/** Plain sentence when a temporary test may not live at this repo-relative path, else null. */
export function testPathProblem(file: unknown): string | null {
  if (typeof file !== 'string' || !file.trim()) return 'Give the test file as path, relative to the repo root.';
  if (file.startsWith('/') || file.includes('\\') || file.split('/').some((p) => p === '..' || p === '.' || p === '')) {
    return `${file} is not a plain repo-relative path (no leading /, no .. or empty parts).`;
  }
  if (file.split('/').some((p) => p.startsWith('.'))) return `${file} is inside a hidden folder; put the test next to the project's own tests.`;
  if (!testLanguage(file)) {
    return `${file} is not a test file Wizualizer records: use a pytest file (test_*.py or *_test.py) or a JUnit class under src/test/java whose name ends in Test, Tests or IT.`;
  }
  return null;
}

/** Folder Wizualizer runs in for a test: the nearest folder above it with a build or pytest file, else the repo root. */
export function projectDirFor(file: string, exists: (rel: string) => boolean): string {
  const lang = testLanguage(file);
  const markers = lang === 'java'
    ? ['pom.xml', 'build.gradle', 'build.gradle.kts']
    : ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'tox.ini', 'setup.py', 'requirements.txt'];
  let dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.';
  if (lang === 'java') dir = file.slice(0, file.indexOf('src/test/java/')).replace(/\/$/, '') || '.';
  for (;;) {
    if (markers.some((m) => exists(dir === '.' ? m : `${dir}/${m}`))) return dir;
    if (dir === '.') return '.';
    dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '.';
  }
}

/** Path of `file` as seen from project folder `dir`. */
export function relTo(dir: string, file: string): string {
  return dir === '.' ? file : file.slice(dir.length + 1);
}

/** The ids `wiz list` printed (run in `dir`) that are tests in `file`. */
export function testIdsIn(file: string, dir: string, listed: string[]): string[] {
  const rel = relTo(dir, file);
  if (testLanguage(file) === 'java') {
    const cls = rel.slice(rel.indexOf('src/test/java/') + 'src/test/java/'.length).replace(/\.java$/, '').replace(/\//g, '.');
    return listed.filter((id) => id.startsWith(`${cls}#`) || id.startsWith(`${cls}$`));
  }
  return listed.filter((id) => id.startsWith(`${rel}::`));
}

const STATES = new Set(['ran', 'not_run', 'import_time', 'neutral']);

/** Reads what a test's recording says (Wizualizer's trace JSON: meta + coverage), with file paths made repo-relative. */
export function readTrace(trace: any, dir: string): Pick<WizTestResult, 'outcome' | 'message' | 'focus' | 'lines' | 'ms'> {
  const meta = trace?.meta ?? {};
  const outcome: Outcome = ['passed', 'failed', 'error', 'skipped'].includes(meta.outcome) ? meta.outcome : 'error';
  const lines: WizTestResult['lines'] = {};
  const prefix = (f: string) => (dir === '.' ? f : `${dir}/${f}`);
  for (const [f, byLine] of Object.entries<Record<string, string>>(trace?.coverage?.files ?? {})) {
    const out: Record<string, LineState> = {};
    for (const [n, st] of Object.entries(byLine ?? {})) if (STATES.has(st)) out[n] = st as LineState;
    lines[prefix(f)] = out;
  }
  const focus = typeof meta.focus === 'string' && meta.focus ? prefix(meta.focus) : undefined;
  return {
    outcome,
    ...(meta.message ? { message: String(meta.message).slice(0, 2000) } : {}),
    ...(focus ? { focus } : {}),
    lines,
    ...(typeof meta.duration_ms === 'number' ? { ms: meta.duration_ms } : {}),
  };
}

/** Counts for the whole run: a changed line counts as ran when any test ran it. */
export function summarize(tests: WizTestResult[]): WizRunSummary {
  const merged = new Map<string, LineState>();
  for (const t of tests) {
    for (const [f, byLine] of Object.entries(t.lines)) {
      for (const [n, st] of Object.entries(byLine)) {
        const k = `${f}:${n}`;
        const was = merged.get(k);
        if (st === 'ran' || !was) merged.set(k, st);
      }
    }
  }
  let ran = 0;
  let notRun = 0;
  for (const st of merged.values()) {
    if (st === 'ran') ran++;
    else if (st === 'not_run') notRun++;
  }
  return {
    tests: tests.length,
    passed: tests.filter((t) => t.outcome === 'passed').length,
    failed: tests.filter((t) => t.outcome === 'failed' || t.outcome === 'error').length,
    changedLines: { ran, notRun, measured: ran + notRun },
  };
}

/** Changed lines no test ran, per file (for an agent deciding what to test next). */
export function notRunLines(tests: WizTestResult[]): Record<string, number[]> {
  const ran = new Set<string>();
  const missing = new Map<string, Set<number>>();
  for (const t of tests) for (const [f, byLine] of Object.entries(t.lines)) for (const [n, st] of Object.entries(byLine)) if (st === 'ran') ran.add(`${f}:${n}`);
  for (const t of tests) for (const [f, byLine] of Object.entries(t.lines)) for (const [n, st] of Object.entries(byLine)) {
    if (st !== 'not_run' || ran.has(`${f}:${n}`)) continue;
    if (!missing.has(f)) missing.set(f, new Set());
    missing.get(f)!.add(Number(n));
  }
  return Object.fromEntries([...missing].map(([f, s]) => [f, [...s].sort((a, b) => a - b)]));
}

/** Folder-safe key for a branch name. */
export function branchKey(branch: string): string {
  let h = 0;
  for (const c of branch) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `${branch.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60)}-${h.toString(36)}`;
}

export const isTestPath = (file: string) => testLanguage(file) !== null
  || /(^|\/)(tests?|__tests__)\//.test(file) || /(^|\/)conftest\.py$/.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
