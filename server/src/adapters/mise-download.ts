// Verilizer's own copy of mise, fetched the first time a recording needs a toolchain and this machine has no mise.
// One pinned release, checked against its published SHA-256 before it is used. It lives in <home>/tools/mise and keeps
// everything it installs there too, so the user's shell, PATH and global mise setup are never touched.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MISE_VERSION = '2026.12.12';
/** SHA-256 of each release binary, from https://github.com/jdx/mise/releases/download/v<version>/SHASUMS256.txt. */
const MISE_SHA256: Record<string, string> = {
  'linux-arm64': '5e5eaeefa5d7fcb82194ebda95259fc10829c945f734cf96b15b452f7f409266',
  'linux-x64': 'cc98a038f7c1cc65842e94f2f6640c030f992482163f50cdb86f38232b6a7a7b',
  'macos-arm64': 'e8f3262fecfbb5ce5f02f22741aab81c9cfbd133c6664b653dd57a3b7d9feb25',
  'macos-x64': 'd986ca0ba4c3d0b3242b6b2eccd9ce7f88cef88f5a4264159c4b631d0f8096ab',
};

/** mise's name for this machine ("macos-arm64"), or null when mise has no build for it. */
export function misePlatform(platform = process.platform, arch = process.arch): string | null {
  const os = platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : null;
  const cpu = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'x64' : null;
  return os && cpu ? `${os}-${cpu}` : null;
}

/** Where Verilizer's own mise and everything it installs live. */
export function ownMiseDir(home: string): string {
  return path.join(home, 'tools', 'mise');
}

/** Settings that keep Verilizer's own mise inside its folder (data, cache, state and config). */
export function ownMiseEnv(home: string): Record<string, string> {
  const d = ownMiseDir(home);
  return {
    MISE_DATA_DIR: path.join(d, 'data'), MISE_CACHE_DIR: path.join(d, 'cache'),
    MISE_STATE_DIR: path.join(d, 'state'), MISE_CONFIG_DIR: path.join(d, 'config'),
    MISE_GLOBAL_CONFIG_FILE: path.join(d, 'config', 'config.toml'),
    XDG_CACHE_HOME: path.join(d, 'cache'), // signature checks cache here too
  };
}

export type Download = (url: string, signal?: AbortSignal) => Promise<Buffer>;

const httpDownload: Download = async (url, signal) => {
  const r = await fetch(url, { signal, redirect: 'follow' });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};

/**
 * The path of Verilizer's own mise, downloading it first if it is not there yet.
 * Returns { problem } (one plain sentence) when this machine has no mise build or the download fails or does not match.
 */
export async function ensureOwnMise(home: string, signal?: AbortSignal, download: Download = httpDownload,
  platform = misePlatform()): Promise<{ bin: string } | { problem: string }> {
  const bin = path.join(ownMiseDir(home), 'bin', 'mise');
  if (fs.existsSync(bin)) return { bin };
  if (!platform || !MISE_SHA256[platform]) return { problem: `Verilizer cannot fetch mise for ${process.platform}/${process.arch}; install mise (https://mise.jdx.dev) and run again.` };
  const url = `https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-${platform}`;
  let body: Buffer;
  try { body = await download(url, signal); } catch (e) {
    return { problem: `Verilizer could not download mise (${(e as Error).message}). Check the internet connection and run again.` };
  }
  const sum = crypto.createHash('sha256').update(body).digest('hex');
  if (sum !== MISE_SHA256[platform]) return { problem: `The mise download from ${url} did not match its checksum; nothing was installed.` };
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const part = `${bin}.part.${process.pid}`;
  fs.writeFileSync(part, body, { mode: 0o755 });
  fs.renameSync(part, bin);
  return { bin };
}
