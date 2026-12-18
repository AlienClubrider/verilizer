// Wizualizer through its CLI (`wiz list`, `wiz run`). https://github.com/AlienClubrider/wizualizer
import { spawn } from 'node:child_process';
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
}

/** Finds the wiz command: VERILIZER_WIZ, else `wiz` on PATH, else ~/.local/bin/wiz (where pipx and uv put it). */
export function findWiz(env = process.env): string | null {
  if (env.VERILIZER_WIZ) return env.VERILIZER_WIZ;
  const dirs = [...(env.PATH ?? '').split(path.delimiter), path.join(os.homedir(), '.local', 'bin')];
  for (const d of dirs) if (d && fs.existsSync(path.join(d, 'wiz'))) return path.join(d, 'wiz');
  return null;
}

export const WIZ_MISSING = 'Wizualizer (wiz) is not installed where the Verilizer server runs: install it with ' +
  '`uv tool install git+https://github.com/AlienClubrider/wizualizer` (or pipx), or point VERILIZER_WIZ at it.';

export class WizCli implements WizRecorder {
  constructor(private readonly bin: string | null) {}

  private exec(cwd: string, args: string[], timeoutSec: number, signal?: AbortSignal, extraEnv: Record<string, string> = {}): Promise<WizExit> {
    if (!this.bin) return Promise.resolve({ code: 127, output: WIZ_MISSING });
    if (signal?.aborted) return Promise.resolve({ code: 130, output: 'wiz was not started: Verilizer is stopping.' });
    // Recordings stay on this machine; wiz has no telemetry, these only keep the build tools quiet.
    const env = { ...process.env, DO_NOT_TRACK: '1', GRADLE_OPTS: process.env.GRADLE_OPTS ?? '-Dorg.gradle.daemon=false', PYTHONDONTWRITEBYTECODE: '1', ...extraEnv };
    return new Promise((resolve) => {
      let stopped: 'timeout' | 'abort' | null = null;
      // wiz runs in its own process group, so a stop reaches the pytest or gradle it started too
      // (spawn, not execFile: execFile does not pass `detached` on)
      const child = spawn(this.bin!, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
        if (spawnError?.code === 'ENOENT') return resolve({ code: 127, output: WIZ_MISSING });
        if (stopped === 'abort') return resolve({ code: 130, output: `${output}\nwiz stopped: Verilizer is stopping.`.trim() });
        if (stopped === 'timeout') return resolve({ code: 124, output: `${output}\nwiz stopped after ${timeoutSec}s.`.trim() });
        if (spawnError) return resolve({ code: 1, output: output || spawnError.message });
        resolve({ code: code ?? 1, output });
      });
    });
  }

  async list(cwd: string, o: WizOptions) {
    const r = await this.exec(cwd, ['list', ...(o.python ? ['--python', o.python] : [])], o.timeoutSec ?? 600, o.signal, o.env);
    const ids = r.code === 0 ? r.output.split('\n').map((l) => l.trim()).filter((l) => /(::|#)/.test(l) && !/\s/.test(l)) : [];
    return { ...r, ids };
  }

  async run(cwd: string, id: string, o: WizOptions) {
    const args = ['run', id, '--out', o.out ?? '.wiz', '--timeout', String(o.timeoutSec ?? 300)];
    if (o.base) args.push('--base', o.base);
    if (o.python) args.push('--python', o.python);
    // the test's own time is capped by --timeout; the build before it gets a generous margin
    const r = await this.exec(cwd, args, (o.timeoutSec ?? 300) + 900, o.signal, o.env);
    const html = r.output.split('\n').map((l) => l.trim()).reverse().find((l) => l.endsWith('.html'));
    return { ...r, ...(html ? { html: path.basename(html) } : {}) };
  }
}

function signalGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  try { process.kill(-pid, sig); } catch { /* already gone */ }
}
