// The Wizualizer recorder through its CLI (`list`, `run`). It ships inside Verilizer (recorder/, plain Python, no
// dependencies) and runs on a Python 3.12+: the repo's own .venv, one mise provides, or one on this machine.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface WizOptions {
  python?: string; base?: string; out?: string; timeoutSec?: number;
  /** Extra environment for wiz and the build it starts (the JDK and Maven/Gradle Verilizer provides). */
  env?: Record<string, string>;
  /** Aborting it stops wiz and everything it started (pytest, gradle). */
  signal?: AbortSignal;
}
export interface WizExit { code: number; output: string }

/** Port the Wizualizer use cases depend on, so tests can stand in for the real CLI. */
export interface WizRecorder {
  /** Test ids in the project folder `cwd`, as `wiz list` prints them. */
  list(cwd: string, opts: WizOptions): Promise<WizExit & { ids: string[] }>;
  /** Records one test; writes `<out>/<slug>.html` and `.json`. */
  run(cwd: string, id: string, opts: WizOptions): Promise<WizExit & { html?: string }>;
  /** True when recording needs a Python provided for it (none on this machine). */
  needsPython?(): boolean;
}

/** VERILIZER_WIZ: an outside `wiz` command to use instead of the built-in recorder (an override, never needed). */
export function findWiz(env = process.env): string | null {
  return env.VERILIZER_WIZ || null;
}

/** The recorder that ships with Verilizer: `<app>/recorder`, holding the `wizualizer` package. */
export function builtInRecorderDir(appRoot: string): string | null {
  const dir = path.join(appRoot, 'recorder');
  return fs.existsSync(path.join(dir, 'wizualizer', 'cli.py')) ? dir : null;
}

const PY_NAMES = ['python3.14', 'python3.13', 'python3.12', 'python3'];
const pyOk = new Map<string, boolean>();
/** True when `python` runs and is 3.12 or newer (the recorder uses sys.monitoring). Cached per path. */
export function isPython312(python: string): boolean {
  if (!pyOk.has(python)) {
    const r = spawnSync(python, ['-c', 'import sys; print(sys.version_info >= (3, 12))'], { encoding: 'utf8', timeout: 15000 });
    pyOk.set(python, r.status === 0 && r.stdout.trim() === 'True');
  }
  return pyOk.get(python)!;
}

/** First Python 3.12+ on `pathVar` (then where Homebrew and the uv/mise installers put one), or VERILIZER_PYTHON. */
export function findPython(env: NodeJS.ProcessEnv = process.env, pathVar = env.PATH ?? ''): string | null {
  if (env.VERILIZER_PYTHON) return env.VERILIZER_PYTHON;
  const dirs = [...pathVar.split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')];
  for (const name of PY_NAMES) {
    for (const d of dirs) {
      const p = d && path.join(d, name);
      if (p && fs.existsSync(p) && isPython312(p)) return p;
    }
  }
  return null;
}

export const WIZ_MISSING = 'The recorder is missing from this Verilizer install (no recorder/ folder): run `verilizer update`.';
export const PYTHON_MISSING = 'Recording needs Python 3.12 or newer where the Verilizer server runs (Java recordings get one from ' +
  'mise by themselves). Install one with `brew install python@3.13` (macOS) or your package manager, or point VERILIZER_PYTHON at it.';

/** The recorder inside Verilizer, and the Python it runs on when the repo gives none. */
export interface BuiltInRecorder {
  dir: string | null;
  /** A Python 3.12+ on this machine, or null. */
  hostPython: () => string | null;
}

const MAIN = 'import sys; from wizualizer.cli import main; sys.exit(main())';

export class WizCli implements WizRecorder {
  /** @param bin an outside `wiz` (VERILIZER_WIZ); null uses the built-in recorder */
  constructor(private readonly bin: string | null, private readonly builtIn?: BuiltInRecorder) {}

  /** True when a recording would have no Python to run on unless one is provided (Java runs ask mise for it). */
  needsPython(): boolean {
    return !this.bin && !!this.builtIn?.dir && !this.builtIn.hostPython();
  }

  /** The command line: the outside wiz, else the built-in recorder on the repo's Python, mise's, or this machine's. */
  private command(args: string[], python: string | undefined, env: Record<string, string>): { exe: string; argv: string[]; problem?: string } {
    if (this.bin) return { exe: this.bin, argv: args };
    const dir = this.builtIn?.dir;
    if (!dir) return { exe: '', argv: [], problem: WIZ_MISSING };
    const py = (python && isPython312(python) ? python : null)
      ?? (env.PATH ? findPython({}, env.PATH) : null)
      ?? this.builtIn!.hostPython();
    if (!py) return { exe: '', argv: [], problem: PYTHON_MISSING };
    return { exe: py, argv: ['-c', MAIN, ...args] };
  }

  private exec(cwd: string, args: string[], timeoutSec: number, signal?: AbortSignal, extraEnv: Record<string, string> = {}, python?: string): Promise<WizExit> {
    if (signal?.aborted) return Promise.resolve({ code: 130, output: 'wiz was not started: Verilizer is stopping.' });
    const cmd = this.command(args, python, extraEnv);
    if (cmd.problem) return Promise.resolve({ code: 127, output: cmd.problem });
    // Recordings stay on this machine; the recorder has no telemetry, these only keep the build tools quiet.
    const env: Record<string, string | undefined> = { ...process.env, DO_NOT_TRACK: '1', GRADLE_OPTS: process.env.GRADLE_OPTS ?? '-Dorg.gradle.daemon=false', PYTHONDONTWRITEBYTECODE: '1', ...extraEnv };
    if (!this.bin && this.builtIn?.dir) env.PYTHONPATH = [this.builtIn.dir, env.PYTHONPATH].filter(Boolean).join(path.delimiter);
    return new Promise((resolve) => {
      let stopped: 'timeout' | 'abort' | null = null;
      // wiz runs in its own process group, so a stop reaches the pytest or gradle it started too
      // (spawn, not execFile: execFile does not pass `detached` on)
      const child = spawn(cmd.exe, cmd.argv, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const cap = 16 * 1024 * 1024;
      child.stdout.setEncoding('utf8').on('data', (c: string) => { if (stdout.length < cap) stdout += c; });
      child.stderr.setEncoding('utf8').on('data', (c: string) => { if (stderr.length < cap) stderr += c; });
      let hard: NodeJS.Timeout | undefined;
      const killGroup = (why: 'timeout' | 'abort') => {
        if (stopped) return;
        stopped = why;
        signalGroup(child.pid, 'SIGTERM');
        hard = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), 5000);
      };
      const timer = setTimeout(() => killGroup('timeout'), timeoutSec * 1000);
      const onAbort = () => killGroup('abort');
      signal?.addEventListener('abort', onAbort, { once: true });
      let spawnError: NodeJS.ErrnoException | null = null;
      child.on('error', (e: NodeJS.ErrnoException) => { spawnError = e; });
      child.on('close', (code) => {
        clearTimeout(timer);
        clearTimeout(hard);
        signal?.removeEventListener('abort', onAbort);
        const output = `${stdout}${stderr}`.trim();
        if (spawnError?.code === 'ENOENT') return resolve({ code: 127, output: this.bin ? `VERILIZER_WIZ points at ${this.bin}, which is not there; unset it to use the built-in recorder.` : PYTHON_MISSING });
        if (stopped === 'abort') return resolve({ code: 130, output: `${output}\nwiz stopped: Verilizer is stopping.`.trim() });
        if (stopped === 'timeout') return resolve({ code: 124, output: `${output}\nwiz stopped after ${timeoutSec}s.`.trim() });
        if (spawnError) return resolve({ code: 1, output: output || spawnError.message });
        resolve({ code: code ?? 1, output });
      });
    });
  }

  async list(cwd: string, o: WizOptions) {
    const r = await this.exec(cwd, ['list', ...(o.python ? ['--python', o.python] : [])], o.timeoutSec ?? 600, o.signal, o.env, o.python);
    const ids = r.code === 0 ? r.output.split('\n').map((l) => l.trim()).filter((l) => /(::|#)/.test(l) && !/\s/.test(l)) : [];
    return { ...r, ids };
  }

  async run(cwd: string, id: string, o: WizOptions) {
    const args = ['run', id, '--out', o.out ?? '.wiz', '--timeout', String(o.timeoutSec ?? 300)];
    if (o.base) args.push('--base', o.base);
    if (o.python) args.push('--python', o.python);
    // the test's own time is capped by --timeout; the build before it gets a generous margin
    const r = await this.exec(cwd, args, (o.timeoutSec ?? 300) + 900, o.signal, o.env, o.python);
    const html = r.output.split('\n').map((l) => l.trim()).reverse().find((l) => l.endsWith('.html'));
    return { ...r, ...(html ? { html: path.basename(html) } : {}) };
  }
}

function signalGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  try { process.kill(-pid, sig); } catch { /* already gone */ }
}
