// Use cases behind the Wizualizer tab and the MCP's wiz_* tools: temporary tests per repo + branch, kept in
// Verilizer's home (never in the repo), and runs that record them with Wizualizer in a throwaway worktree.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as git from '../adapters/git.js';
import type { WizRecorder } from '../adapters/wiz.js';
import type { ToolProvider } from '../adapters/mise.js';
import type { PythonEnvs } from '../adapters/recorder-venv.js';
import { folderReader } from '../adapters/repo-files.js';
import { describeToolchain, detectJavaToolchain, hostTools } from '../domain/java-toolchain.js';
import {
  branchKey, isTestPath, projectDirFor, readTrace, summarize, testIdsIn, testLanguage, testPathProblem, relTo,
  type WizRun, type WizTestResult,
} from '../domain/wizrun.js';
import { UserError } from './environment.js';
import type { Repo } from './verilizer.js';

export interface WizDeps {
  home: string;
  recorder: WizRecorder;
  repo: (id: string) => Repo;
  /** Provides the JDK and Maven/Gradle a Java repo asks for (mise). Without it, wiz uses whatever is installed. */
  tools?: ToolProvider;
  /** A Python with pytest for a Python project that has no .venv of its own. Without it, wiz uses this machine's. */
  pythonEnvs?: PythonEnvs;
  /** How long one test may run under the recorder (seconds). */
  testTimeoutSec?: number;
}

/** The Python mise installs for the recorder when this machine has no 3.12+. */
export const RECORDER_PYTHON = 'python@3.13';

const MAX_TEST_BYTES = 256 * 1024;
const MAX_TESTS = 50;
const RUN_ID = /^w[0-9a-z]+-[0-9a-f]{6}$/;

export interface TempTest { path: string; bytes: number; updatedAt: number }

export class Wizualizer {
  private readonly active = new Map<string, Promise<void>>(); // run id -> its job
  private readonly stopping = new AbortController();

  constructor(private readonly d: WizDeps) {}

  private root(repoId: string) { return path.join(this.d.home, 'wizualizer', repoId); }
  private testsDir(repoId: string, branch: string) { return path.join(this.root(repoId), 'tests', branchKey(branch)); }
  private runDir(repoId: string, runId: string) { return path.join(this.root(repoId), 'runs', runId); }

  private async checkBranch(repo: Repo, branch: unknown): Promise<string> {
    if (typeof branch !== 'string' || !branch) throw new UserError(400, 'Give branch.');
    if (!(await git.localBranches(repo.path)).includes(branch)) throw new UserError(404, `Repo ${repo.id} has no branch ${branch}.`);
    return branch;
  }

  // ---------- temporary tests ----------
  async listTests(repoId: string, branch: unknown): Promise<TempTest[]> {
    const repo = this.d.repo(repoId);
    const b = await this.checkBranch(repo, branch);
    const dir = this.testsDir(repo.id, b);
    const out: TempTest[] = [];
    const walk = (d: string) => {
      for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else { const st = fs.statSync(full); out.push({ path: path.relative(dir, full).split(path.sep).join('/'), bytes: st.size, updatedAt: Math.round(st.mtimeMs) }); }
      }
    };
    walk(dir);
    return out.sort((a, b2) => a.path.localeCompare(b2.path));
  }

  async putTest(repoId: string, body: any): Promise<TempTest & { language: string; replaced: boolean }> {
    const repo = this.d.repo(repoId);
    const b = await this.checkBranch(repo, body?.branch);
    const problem = testPathProblem(body?.path);
    if (problem) throw new UserError(400, problem);
    const rel: string = body.path;
    if (typeof body.content !== 'string' || !body.content.trim()) throw new UserError(400, 'Give the test source as content.');
    if (Buffer.byteLength(body.content) > MAX_TEST_BYTES) throw new UserError(400, 'A temporary test may be at most 256 KB.');
    if (await git.git(repo.path, ['cat-file', '-e', `${b}:${rel}`]).then(() => true, () => false)) {
      throw new UserError(409, `${rel} is already a file on ${b}. Temporary tests are new files: pick another name.`);
    }
    const file = path.join(this.testsDir(repo.id, b), rel);
    const replaced = fs.existsSync(file);
    if (!replaced && (await this.listTests(repo.id, b)).length >= MAX_TESTS) throw new UserError(400, `A branch can have at most ${MAX_TESTS} temporary tests. Remove some first.`);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, body.content);
    return { path: rel, bytes: Buffer.byteLength(body.content), updatedAt: Date.now(), language: testLanguage(rel)!, replaced };
  }

  async deleteTest(repoId: string, branch: unknown, rel: unknown): Promise<{ ok: true }> {
    const repo = this.d.repo(repoId);
    const b = await this.checkBranch(repo, branch);
    const problem = testPathProblem(rel);
    if (problem) throw new UserError(400, problem);
    const file = path.join(this.testsDir(repo.id, b), rel as string);
    if (!fs.existsSync(file)) throw new UserError(404, `There is no temporary test ${rel} on ${b}.`);
    fs.rmSync(file);
    return { ok: true };
  }

  // ---------- runs ----------
  private readRun(repoId: string, runId: string): WizRun | null {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(this.runDir(repoId, runId), 'run.json'), 'utf8')) as WizRun;
      if (r.state === 'running' && !this.active.has(r.id)) return { ...r, state: 'failed', error: 'The Verilizer server stopped during this run.' };
      return r;
    } catch { return null; }
  }

  private writeRun(r: WizRun): void {
    const dir = this.runDir(r.repo, r.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'run.json.tmp'), JSON.stringify(r));
    fs.renameSync(path.join(dir, 'run.json.tmp'), path.join(dir, 'run.json'));
  }

  /** Runs of a repo (one branch, or all), newest first, without per-line detail. */
  listRuns(repoId: string, branch?: string | null) {
    const repo = this.d.repo(repoId);
    const dir = path.join(this.root(repo.id), 'runs');
    const runs = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((n) => RUN_ID.test(n))
      .map((n) => this.readRun(repo.id, n)).filter((r): r is WizRun => !!r && (!branch || r.branch === branch));
    return runs.sort((a, b) => b.startedAt - a.startedAt).map(({ tests, ...rest }) => ({
      ...rest, tests: tests.map((t) => ({ id: t.id, file: t.file, outcome: t.outcome, ...(t.html ? { html: t.html } : {}) })),
    }));
  }

  getRun(repoId: string, runId: string): WizRun {
    const repo = this.d.repo(repoId);
    const r = RUN_ID.test(runId) ? this.readRun(repo.id, runId) : null;
    if (!r) throw new UserError(404, `There is no Wizualizer run ${runId}.`);
    return r;
  }

  /** Absolute path of one of a run's Wizualizer pages. */
  pageFile(repoId: string, runId: string, name: string): string {
    const r = this.getRun(repoId, runId);
    if (!r.tests.some((t) => t.html === name)) throw new UserError(404, `Run ${runId} has no page ${name}.`);
    const file = path.join(this.runDir(r.repo, r.id), 'out', name);
    if (!fs.existsSync(file)) throw new UserError(404, `The page ${name} is gone.`);
    return file;
  }

  /** Waits for every run in progress (tests and shutdown). */
  async idle(): Promise<void> { await Promise.all([...this.active.values()]); }

  /** Stops every recording in progress (the server is shutting down) and waits for the runs to be saved. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.idle();
  }

  async startRun(repoId: string, body: any): Promise<WizRun> {
    if (this.stopping.signal.aborted) throw new UserError(503, 'Verilizer is stopping; start the run again once it is back.');
    const repo = this.d.repo(repoId);
    const branch = await this.checkBranch(repo, body?.branch);
    const only: string[] | null = Array.isArray(body?.tests) && body.tests.length ? body.tests.map(String) : null;
    const tests = (await this.listTests(repo.id, branch)).map((t) => t.path);
    if (!tests.length) throw new UserError(400, `There are no temporary tests for ${branch} yet. Add some first (MCP: wiz_add_test).`);
    const busy = this.listRuns(repo.id, branch).find((r) => r.state === 'running');
    if (busy) throw new UserError(409, `Run ${busy.id} is still going for ${branch}; wait for it to finish.`);
    const base = typeof body?.base === 'string' && body.base ? body.base : await git.defaultBranch(repo.path);
    const run: WizRun = {
      id: `w${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`, repo: repo.id, branch, base, state: 'running',
      startedAt: Date.now(), changedFiles: [], testFiles: tests, tests: [], summary: summarize([]),
    };
    run.head = (await git.git(repo.path, ['rev-parse', '--short=12', branch]).catch(() => '')) || undefined;
    run.changedFiles = (await git.changedFiles(repo.path, base, branch).catch(() => [])).filter((f) => !isTestPath(f));
    this.writeRun(run);
    const job = this.record(repo, run, only).finally(() => this.active.delete(run.id));
    this.active.set(run.id, job);
    return run;
  }

  private async record(repo: Repo, run: WizRun, only: string[] | null): Promise<void> {
    const work = path.join(this.d.home, 'worktrees', `wiz-${run.id}`);
    const outDir = path.join(this.runDir(repo.id, run.id), 'out');
    const logDir = path.join(this.runDir(repo.id, run.id), 'logs');
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    try {
      await git.addWorktree(repo.path, work, run.branch);
      const src = this.testsDir(repo.id, run.branch);
      for (const t of run.testFiles) {
        fs.mkdirSync(path.dirname(path.join(work, t)), { recursive: true });
        fs.copyFileSync(path.join(src, t), path.join(work, t));
      }
      const exists = (rel: string) => fs.existsSync(path.join(work, rel));
      const byDir = new Map<string, string[]>();
      for (const t of run.testFiles) {
        const dir = projectDirFor(t, exists);
        byDir.set(dir, [...(byDir.get(dir) ?? []), t]);
      }
      for (const [dir, files] of byDir) {
        const cwd = path.join(work, dir);
        let python = files.some((f) => testLanguage(f) === 'python') ? findVenvPython(repo.path, dir) ?? null : undefined;
        if (python === null && this.d.pythonEnvs) {
          const p = await this.d.pythonEnvs.ensure(`${repo.path}\0${dir}`, cwd, this.stopping.signal);
          this.throwIfStopping();
          if ('problem' in p) {
            for (const f of files) run.tests.push({ id: relTo(dir, f), file: f, outcome: 'error', lines: {}, message: p.problem });
            this.save(run);
            continue;
          }
          python = p.python;
        }
        let env: Record<string, string> | undefined;
        if (files.some((f) => testLanguage(f) === 'java')) {
          const java = await this.javaEnv(work, dir, logDir);
          this.throwIfStopping();
          if ('problem' in java) {
            for (const f of files) run.tests.push({ id: relTo(dir, f), file: f, outcome: 'error', lines: {}, message: java.problem });
            this.save(run);
            continue;
          }
          env = java.env;
          if (java.text) { (run.toolchains ??= []).push({ dir, text: java.text }); this.save(run); }
        }
        const listed = await this.d.recorder.list(cwd, { python: python ?? undefined, env, signal: this.stopping.signal });
        this.throwIfStopping();
        fs.writeFileSync(path.join(logDir, `list-${dir.replace(/[^\w.-]+/g, '_')}.log`), listed.output);
        for (const f of files) {
          let ids = testIdsIn(f, dir, listed.ids);
          if (only) ids = ids.filter((id) => only.includes(id) || only.includes(`${f}`));
          if (!ids.length) {
            if (only) continue;
            run.tests.push({
              id: relTo(dir, f), file: f, outcome: 'error', lines: {},
              message: listed.code !== 0 ? `wiz list failed in ${dir}: ${tail(listed.output)}` : `wiz list found no test in ${f}. Check the test names (test_* functions, or @Test methods).`,
            });
            this.save(run);
            continue;
          }
          for (const id of ids) {
            const r = await this.d.recorder.run(cwd, id, { python: python ?? undefined, env, base: run.base, out: outDir, timeoutSec: this.d.testTimeoutSec ?? 300, signal: this.stopping.signal });
            this.throwIfStopping();
            const slug = id.replace(/[^\w.-]+/g, '_').slice(0, 120);
            fs.writeFileSync(path.join(logDir, `${slug}.log`), r.output);
            const trace = r.html ? readJson(path.join(outDir, r.html.replace(/\.html$/, '.json'))) : null;
            const result: WizTestResult = trace
              ? { id, file: f, ...readTrace(trace, dir), html: r.html }
              : { id, file: f, outcome: 'error', lines: {}, message: `Wizualizer could not record it (exit ${r.code}): ${tail(r.output)}` };
            run.tests.push(result);
            this.save(run);
          }
        }
      }
      run.state = 'finished';
    } catch (e) {
      run.state = 'failed';
      run.error = (e as Error).message;
    } finally {
      await git.removeWorktree(repo.path, work).catch(() => {});
      run.finishedAt = Date.now();
      this.save(run);
    }
  }

  /** The JDK and Maven/Gradle the Java project in `dir` asks for, from mise, as env for wiz and the build. */
  private async javaEnv(work: string, dir: string, logDir: string): Promise<{ env?: Record<string, string>; text?: string } | { problem: string }> {
    const tc = detectJavaToolchain(folderReader(work), dir);
    if (!tc || !this.d.tools) return {};
    const text = describeToolchain(tc);
    const host = hostTools(tc);
    if (tc.wrapper) {
      // a wrapper committed without its executable bit still runs; this checkout is thrown away after the run
      const w = path.join(work, tc.buildRoot, tc.tool === 'maven' ? 'mvnw' : 'gradlew');
      try { fs.chmodSync(w, fs.statSync(w).mode | 0o111); } catch { /* wiz says what is missing */ }
    }
    // the recorder itself runs on Python 3.12+; with none on this machine, mise provides that too
    const specs = [...host.specs, ...(this.d.recorder.needsPython?.() ? [RECORDER_PYTHON] : [])];
    const p = await this.d.tools.provide(specs, this.stopping.signal);
    const log = [text, `tools: ${specs.join(' ')}`];
    if ('problem' in p) {
      fs.writeFileSync(path.join(logDir, `toolchain-${dir.replace(/[^\w.-]+/g, '_')}.log`), [...log, p.problem].join('\n'));
      return { problem: `${text}. ${p.problem}` };
    }
    const env = { ...p.env };
    if (tc.tool === 'gradle') {
      // Gradle finds the toolchain JDK(s) here instead of downloading one
      const homes = [host.runJdk, ...host.extraJdks].map((s) => p.homes[s]).filter(Boolean);
      if (homes.length) env.WIZ_GRADLE_ARGS = [process.env.WIZ_GRADLE_ARGS, `-Porg.gradle.java.installations.paths=${homes.join(',')}`].filter(Boolean).join(' ');
    }
    log.push(`JAVA_HOME=${env.JAVA_HOME ?? '(not set)'}`, ...(env.WIZ_GRADLE_ARGS ? [`WIZ_GRADLE_ARGS=${env.WIZ_GRADLE_ARGS}`] : []));
    fs.writeFileSync(path.join(logDir, `toolchain-${dir.replace(/[^\w.-]+/g, '_')}.log`), log.join('\n'));
    return { env, text };
  }

  private throwIfStopping(): void {
    if (this.stopping.signal.aborted) throw new Error('The Verilizer server stopped during this run.');
  }

  private save(run: WizRun): void {
    run.summary = summarize(run.tests);
    this.writeRun(run);
  }
}

/** The repo's own virtualenv for pytest (untracked, so it is not in the worktree): nearest to the project folder. */
function findVenvPython(repoPath: string, dir: string): string | undefined {
  let d = dir;
  for (;;) {
    for (const v of ['.venv', 'venv']) {
      const p = path.join(repoPath, d, v, 'bin', 'python');
      if (fs.existsSync(p)) return p;
    }
    if (d === '.') return undefined;
    d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '.';
  }
}

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function tail(text: string, n = 6): string {
  return text.trim().split('\n').slice(-n).join(' | ').slice(0, 800);
}
