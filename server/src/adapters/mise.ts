// Host toolchains through mise (https://mise.jdx.dev): installs a JDK, Maven or Gradle once per version and gives the
// environment (PATH, JAVA_HOME) that puts them first, without touching the developer's shell or global config.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type Provided = { env: Record<string, string>; homes: Record<string, string> } | { problem: string };

/** Port the Wizualizer use case depends on, so tests can stand in for mise. */
export interface ToolProvider {
  /** Installs what is missing, then returns the env that puts these tools first and each spec's install folder. */
  provide(specs: string[], signal?: AbortSignal): Promise<Provided>;
}

/** Finds mise: VERILIZER_MISE, else `mise` on PATH, else where its installer (~/.local/bin) or Homebrew puts it. */
export function findMise(env = process.env): string | null {
  if (env.VERILIZER_MISE) return env.VERILIZER_MISE;
  const dirs = [...(env.PATH ?? '').split(path.delimiter), path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const d of dirs) if (d && fs.existsSync(path.join(d, 'mise'))) return path.join(d, 'mise');
  return null;
}

export const MISE_MISSING = 'Java tests need mise (https://mise.jdx.dev) where the Verilizer server runs: it provides the JDK and ' +
  'Maven or Gradle each repo asks for. Install it with `curl https://mise.run | sh` (Linux or macOS) or `brew install mise` (macOS), ' +
  'or point VERILIZER_MISE at it. No JDK, Maven or Gradle needs to be installed besides it.';

/** Settings for every mise call: no download tracking, no prompts, no update check, no repo config. */
export function miseEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    MISE_USE_VERSIONS_HOST_TRACK: 'false', // the versions host would count downloads
    MISE_AUTO_UPDATE: 'false',
    MISE_YES: '1',
    MISE_QUIET: '1',
    MISE_EXPERIMENTAL: 'false',
  };
}

export class Mise implements ToolProvider {
  /** @param cwd a folder with no repo config in it (Verilizer's home), so a repo's mise.toml is never read or trusted */
  constructor(private readonly bin: string | null, private readonly cwd: string) {}

  private run(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<{ code: number; out: string }> {
    return new Promise((resolve) => {
      execFile(this.bin!, args, { cwd: this.cwd, env: miseEnv(), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, signal }, (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
        if (e?.code === 'ENOENT') return resolve({ code: 127, out: MISE_MISSING });
        resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${stdout}${stderr}`.trim() });
      });
    });
  }

  async provide(specs: string[], signal?: AbortSignal): Promise<Provided> {
    if (!this.bin) return { problem: MISE_MISSING };
    const install = await this.run(['install', ...specs], 20 * 60_000, signal);
    if (install.code === 127) return { problem: MISE_MISSING };
    if (install.code !== 0) return { problem: `mise could not install ${specs.join(', ')}: ${install.out.split('\n').slice(-4).join(' | ')}` };
    const env = await this.run(['env', '--json', ...specs], 60_000, signal);
    let parsed: Record<string, string>;
    try { parsed = JSON.parse(env.out); } catch { return { problem: `mise env gave no JSON for ${specs.join(', ')}: ${env.out.slice(0, 300)}` }; }
    const homes: Record<string, string> = {};
    for (const s of specs) {
      const w = await this.run(['where', s], 60_000, signal);
      if (w.code === 0 && w.out) homes[s] = w.out.split('\n').pop()!.trim();
    }
    return { env: parsed, homes };
  }
}
