// Composition root: settings from the environment, then the HTTP server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Docker } from './adapters/docker.js';
import { AppArmorShim } from './adapters/apparmor-shim.js';
import { createApi } from './adapters/http/api.js';
import { Verify } from './app/verify.js';
import { Wizualizer } from './app/wizualizer.js';
import { WizCli, findWiz } from './adapters/wiz.js';
import { Mise, findMise } from './adapters/mise.js';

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
  mise: string | null;
}

export function settingsFromEnv(env = process.env): Settings {
  const shim = env.VERIFY_APPARMOR_SHIM === '1';
  return {
    port: Number(env.VERIFY_PORT ?? 8895),
    host: env.VERIFY_HOST ?? '127.0.0.1',
    home: path.resolve(env.VERIFY_HOME ?? path.join(os.homedir(), '.verify')),
    apparmorShim: shim,
    // a separate BuildKit container builds images where the daemon's own BuildKit cannot run steps (same hosts as the shim)
    builder: env.VERIFY_BUILDER || (shim ? 'verify-builder' : undefined),
    flociImage: env.VERIFY_FLOCI_IMAGE ?? 'floci/floci:2.7.0',
    edgeImage: env.VERIFY_EDGE_IMAGE ?? 'node:22-alpine',
    webDir: findWeb(env.VERIFY_WEB_DIR),
    wiz: findWiz(env),
    mise: findMise(env),
  };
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
  const verify = new Verify({
    docker, home: s.home, edgeScript: path.join(serverRoot, 'src', 'adapters', 'edge', 'edge.mjs'),
    flociImage: s.flociImage, edgeImage: s.edgeImage, shimDir,
    startShim: async () => { await shim?.start(); },
    secrets: (name) => process.env[name],
  }, async () => { await shim?.stop(); });
  const orphans = await verify.cleanupOrphans();
  const wiz = new Wizualizer({ home: s.home, recorder: new WizCli(s.wiz), tools: new Mise(s.mise, s.home), repo: (id) => verify.repo(id) });
  const server = createApi(verify, s.webDir, wiz);
  await new Promise<void>((resolve) => server.listen(s.port, s.host, () => resolve()));
  const stop = async () => {
    server.closeAllConnections();
    server.close();
    await Promise.all([wiz.stop(), verify.stopAll()]);
    await shim?.stop();
  };
  return { server, verify, wiz, stop, orphans };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const s = settingsFromEnv();
  const { stop, orphans } = await startServer(s);
  console.log(`Verify on http://${s.host}:${s.port}${s.webDir ? ` (screen from ${s.webDir})` : ' (no web/ build found)'}${s.apparmorShim ? ' [homelab AppArmor shim on]' : ''}`);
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
