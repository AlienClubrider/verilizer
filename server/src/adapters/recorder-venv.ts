// A Python with pytest for recording a Python project that has no .venv of its own. Verilizer keeps one virtualenv per
// project in <home>/tools/venvs, made from this machine's Python 3.12+ or, when there is none, one mise provides.
// It installs pytest and the project's requirements*.txt, and makes it again only when those files change.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ToolProvider } from './mise.js';
import { findPython } from './wiz.js';

/** Port the Wizualizer use case depends on, so tests can stand in for pip and the network. */
export interface PythonEnvs {
  /**
   * A Python with pytest (and the project's requirements) for the project in `dir`.
   * @param key stable name of the project (repo path + folder), so each project keeps its own env between runs
   */
  ensure(key: string, dir: string, signal?: AbortSignal): Promise<{ python: string } | { problem: string }>;
}

const REQUIREMENTS = ['requirements.txt', 'requirements-dev.txt', 'requirements-test.txt'];

export class RecorderVenvs implements PythonEnvs {
  /**
   * @param hostPython this machine's Python 3.12+, or null
   * @param tools provides `pythonSpec` (mise) when the machine has none, or its own cannot make a venv
   */
  constructor(private readonly home: string, private readonly hostPython: () => string | null,
    private readonly tools: ToolProvider | undefined, private readonly pythonSpec: string) {}

  async ensure(key: string, dir: string, signal?: AbortSignal): Promise<{ python: string } | { problem: string }> {
    const reqs = REQUIREMENTS.filter((f) => fs.existsSync(path.join(dir, f)));
    const stamp = crypto.createHash('sha256').update(['pytest', ...reqs.map((f) => `${f}\n${fs.readFileSync(path.join(dir, f), 'utf8')}`)].join('\0')).digest('hex');
    const venv = path.join(this.home, 'tools', 'venvs', crypto.createHash('sha256').update(key).digest('hex').slice(0, 16));
    const python = path.join(venv, 'bin', 'python');
    const stampFile = path.join(venv, '.verilizer-stamp');
    if (fs.existsSync(python) && readText(stampFile) === stamp) return { python };

    let made: string | null = null;
    const problems: string[] = [];
    for (const base of [() => this.hostPython(), () => this.provided(signal, problems)]) {
      const b = await base();
      if (!b) continue;
      fs.rmSync(venv, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(venv), { recursive: true });
      const r = await run(b, ['-m', 'venv', venv], dir, 120_000, this.pipCache(), signal);
      if (r.code === 0 && fs.existsSync(python)) { made = b; break; }
      problems.push(`${b} could not make a virtualenv: ${lastLines(r.out)}`);
    }
    if (!made) return { problem: `No Python 3.12+ to record this Python project on. ${problems.join(' ')}`.trim() };

    const pip = await run(python, ['-m', 'pip', 'install', '-q', 'pytest', ...reqs.flatMap((f) => ['-r', f])], dir, 20 * 60_000, this.pipCache(), signal);
    if (pip.code !== 0) return { problem: `pip could not install pytest${reqs.length ? ` and ${reqs.join(', ')}` : ''}: ${lastLines(pip.out)}` };
    fs.writeFileSync(stampFile, stamp);
    return { python };
  }

  private pipCache(): string { return path.join(this.home, 'tools', 'cache', 'pip'); }

  private async provided(signal: AbortSignal | undefined, problems: string[]): Promise<string | null> {
    if (!this.tools) return null;
    const p = await this.tools.provide([this.pythonSpec], signal);
    if ('problem' in p) { problems.push(p.problem); return null; }
    return findPython({}, p.env.PATH ?? '');
  }
}

function readText(f: string): string | null {
  try { return fs.readFileSync(f, 'utf8'); } catch { return null; }
}

function lastLines(s: string): string {
  return s.trim().split('\n').slice(-4).join(' | ');
}

function run(exe: string, args: string[], cwd: string, timeout: number, cacheDir: string, signal?: AbortSignal): Promise<{ code: number; out: string }> {
  // pip never asks, never checks for a newer pip, and caches in Verilizer's folder
  const env = { ...process.env, PIP_CACHE_DIR: cacheDir, PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_NO_INPUT: '1', PYTHONDONTWRITEBYTECODE: '1', DO_NOT_TRACK: '1' };
  return new Promise((resolve) => {
    execFile(exe, args, { cwd, env, timeout, signal, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${stdout}${stderr}` || (e?.message ?? '') });
    });
  });
}
