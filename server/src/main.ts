// Composition root: settings from the environment, then the HTTP server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Docker } from './adapters/docker.js';
import { AppArmorShim } from './adapters/apparmor-shim.js';
import { createApi } from './adapters/http/api.js';
import { Verilizer } from './app/verilizer.js';
import { RECORDER_PYTHON, Wizualizer } from './app/wizualizer.js';
import { WizCli, builtInRecorderDir, findPython, findWiz } from './adapters/wiz.js';
import { Mise, findMise } from './adapters/mise.js';
import { RecorderVenvs } from './adapters/recorder-venv.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(here, '..', '..');

export interface Settings {
  port: number;
  host: string;
  home: string;
  apparmorShim: boolean;
  builder?: string;
  flociImage: string;
  edgeImage: string;
  webDir: string | null;
  wiz: string | null;
  /** The recorder that ships with Verilizer (recorder/), and the Python 3.12+ it runs on when a repo gives none. */
  recorder: string | null;
  python: () => string | null;
  mise: string | null;
}

/** VERIFY_* settings from before the rename to Verilizer still count when the VERILIZER_* one is not set. */
export function withOldNames(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('VERIFY_') && out['VERILIZER_' + k.slice(7)] === undefined) out['VERILIZER_' + k.slice(7)] = v;
  }
  return out;
}

/** ~/.verilizer, or ~/.verify when only that one exists (state from before the rename). */
function defaultHome(): string {
  const home = path.join(os.homedir(), '.verilizer');
  const old = path.join(os.homedir(), '.verify');
  return !fs.existsSync(home) && fs.existsSync(old) ? old : home;
}

export function settingsFromEnv(given = process.env): Settings {
  const env = withOldNames(given);
  const shim = env.VERILIZER_APPARMOR_SHIM === '1';
  return {
    port: Number(env.VERILIZER_PORT ?? 8895),
    host: env.VERILIZER_HOST ?? '127.0.0.1',
    home: path.resolve(env.VERILIZER_HOME ?? defaultHome()),
    apparmorShim: shim,
    // a separate BuildKit container builds images where the daemon's own BuildKit cannot run steps (same hosts as the shim)
    builder: env.VERILIZER_BUILDER || (shim ? 'verilizer-builder' : undefined),
    flociImage: env.VERILIZER_FLOCI_IMAGE ?? 'floci/floci:2.7.0',
    edgeImage: env.VERILIZER_EDGE_IMAGE ?? 'node:22-alpine',
    webDir: findWeb(env.VERILIZER_WEB_DIR),
    wiz: findWiz(env),
    recorder: builtInRecorderDir(path.resolve(serverRoot, '..')),
    python: once(() => findPython(env)),
    mise: findMise(env),
  };
}

function once<T>(f: () => T): () => T {
  let done = false;
  let v: T;
  return () => { if (!done) { v = f(); done = true; } return v; };
}

function findWeb(explicit?: string): string | null {
  const candidates = explicit ? [explicit] : [path.join(serverRoot, '..', 'web', 'dist'), path.join(serverRoot, '..', 'web')];
  for (const c of candidates) if (fs.existsSync(path.join(c, 'index.html'))) return path.resolve(c);
  return null;
}

export async function startServer(s: Settings) {
  fs.mkdirSync(s.home, { recursive: true, mode: 0o700 });
  const docker = new Docker({ unconfined: s.apparmorShim, builder: s.builder });
  const shimDir = s.apparmorShim ? path.join(s.home, 'shim') : null;
  const shim = shimDir ? new AppArmorShim(path.join(shimDir, 'docker.sock')) : null;
  const verilizer = new Verilizer({
    docker, home: s.home, edgeScript: path.join(serverRoot, 'src', 'adapters', 'edge', 'edge.mjs'),
    flociImage: s.flociImage, edgeImage: s.edgeImage, shimDir,
    startShim: async () => { await shim?.start(); },
    secrets: (name) => process.env[name],
  }, async () => { await shim?.stop(); });
  const orphans = await verilizer.cleanupOrphans();
  const tools = new Mise(s.mise, s.home);
  const wiz = new Wizualizer({
    home: s.home, recorder: new WizCli(s.wiz, { dir: s.recorder, hostPython: s.python }), tools, repo: (id) => verilizer.repo(id),
    pythonEnvs: s.wiz ? undefined : new RecorderVenvs(s.home, s.python, tools, RECORDER_PYTHON),
  });
  const server = createApi(verilizer, s.webDir, wiz);
  await new Promise<void>((resolve) => server.listen(s.port, s.host, () => resolve()));
  const stop = async () => {
    server.closeAllConnections();
    server.close();
    await Promise.all([wiz.stop(), verilizer.stopAll()]);
    await shim?.stop();
  };
  return { server, verilizer, wiz, stop, orphans };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const s = settingsFromEnv();
  const { stop, orphans } = await startServer(s);
  console.log(`Verilizer on http://${s.host}:${s.port}${s.webDir ? ` (screen from ${s.webDir})` : ' (no web/ build found)'}${s.apparmorShim ? ' [homelab AppArmor shim on]' : ''}`);
  if (orphans.length) console.log(`Removed leftovers of earlier environments: ${orphans.join(', ')}`);
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, async () => {
      if (stopping) process.exit(1);
      stopping = true;
      console.log('Stopping environments...');
      await stop();
      process.exit(0);
    });
  }
}
