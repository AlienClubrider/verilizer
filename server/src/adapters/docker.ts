// Docker through its CLI (no SDK dependency). Everything Verilizer creates carries the label verilizer.env=<env id>.
import { execFile, spawn, type ChildProcess } from 'node:child_process';

export interface DockerOptions {
  /** add --security-opt apparmor=unconfined to every container (hosts that cannot load AppArmor profiles) */
  unconfined: boolean;
  /** buildx builder to build with (hosts where the daemon's own BuildKit cannot run steps); empty = docker build */
  builder?: string;
}

export class DockerError extends Error {}

const SAYS_WHY = /error|wrong|fail|cannot|can't|could not|not found|no such|denied|missing|unable|exception/i;
const NOISE = /^#\d+ (sha256|DONE|CACHED|extracting|resolve|transferring|\[internal\])|^\s*\d+ \|/;

/** From build output, the lines that say what went wrong (BuildKit prefixes like "#10 21.09" removed), at most 12. */
export function failureLines(lines: string[]): string[] {
  const clean = lines.filter((l) => !NOISE.test(l)).map((l) => l.replace(/^#\d+ \d+(\.\d+)? /, '').replace(/^\d+(\.\d+)?\s{2,}/, ''));
  const why = [...new Set(clean.filter((l) => SAYS_WHY.test(l)))];
  return (why.length ? why : clean).slice(-12);
}

export class Docker {
  constructor(readonly opts: DockerOptions) {}

  exec(args: string[], opts: { timeoutMs?: number; input?: string } = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile('docker', args, { maxBuffer: 64 * 1024 * 1024, timeout: opts.timeoutMs ?? 120000 }, (err, stdout, stderr) => {
        if (err) reject(new DockerError(`docker ${args[0]} failed: ${(stderr || err.message).trim().split('\n').slice(-3).join(' ')}`));
        else resolve(stdout.trim());
      });
      if (opts.input !== undefined) child.stdin?.end(opts.input);
    });
  }

  private security(): string[] {
    return this.opts.unconfined ? ['--security-opt', 'apparmor=unconfined'] : [];
  }

  async ensureBuilder(): Promise<void> {
    if (!this.opts.builder) return;
    try {
      await this.exec(['buildx', 'inspect', this.opts.builder]);
    } catch {
      await this.exec(['buildx', 'create', '--name', this.opts.builder, '--driver', 'docker-container']);
    }
  }

  /**
   * Builds an image. `dockerfile` is a path, or `{ text }` for a Dockerfile Verilizer wrote (sent on stdin, never saved).
   * `secrets` are build secrets (id -> file on this machine), mounted only into the RUN steps that ask for them.
   */
  async build(tag: string, context: string, dockerfile: string | { text: string }, labels: Record<string, string>, onLine?: (l: string) => void,
    secrets: Record<string, string> = {}): Promise<void> {
    const args = this.opts.builder
      ? ['buildx', 'build', '--builder', this.opts.builder, '--load']
      : ['build'];
    const file = typeof dockerfile === 'string' ? dockerfile : '-';
    args.push('--progress=plain', '-t', tag, '-f', file, ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]),
      ...Object.entries(secrets).flatMap(([id, src]) => ['--secret', `id=${id},src=${src}`]), context);
    await this.stream(args, onLine, 900000, typeof dockerfile === 'string' ? undefined : dockerfile.text);
  }

  /** Run a command, passing output lines along; on failure, report the lines that say what went wrong. */
  stream(args: string[], onLine?: (l: string) => void, timeoutMs = 600000, input?: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn('docker', args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
      if (input !== undefined) child.stdin!.end(input);
      const tail: string[] = [];
      const take = (buf: Buffer) => {
        for (const l of buf.toString().split('\n')) {
          if (!l.trim()) continue;
          tail.push(l);
          if (tail.length > 80) tail.shift();
          onLine?.(l);
        }
      };
      child.stdout!.on('data', take);
      child.stderr!.on('data', take);
      const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new DockerError(`docker ${args[0]} failed:\n${failureLines(tail).join('\n')}`));
      });
    });
  }

  async imageExists(ref: string): Promise<boolean> {
    try { await this.exec(['image', 'inspect', ref, '--format', '{{.Id}}']); return true; } catch { return false; }
  }

  async pull(ref: string): Promise<void> {
    if (!(await this.imageExists(ref))) await this.exec(['pull', '-q', ref], { timeoutMs: 600000 });
  }

  async networkCreate(name: string, labels: Record<string, string>): Promise<void> {
    try { await this.exec(['network', 'inspect', name, '--format', '{{.Id}}']); return; } catch { /* create */ }
    await this.exec(['network', 'create', ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]), name]);
  }

  async networkRemove(name: string): Promise<void> {
    try { await this.exec(['network', 'rm', name]); } catch { /* gone */ }
  }

  async run(spec: {
    name: string; image: string; network: string; aliases?: string[]; env?: Record<string, string>; labels?: Record<string, string>;
    publish?: number[]; mounts?: string[]; user?: string; cmd?: string[]; memory?: string;
  }): Promise<string> {
    await this.remove(spec.name);
    const args = ['run', '-d', '--name', spec.name, '--network', spec.network, ...this.security(), '--log-opt', 'max-size=10m'];
    for (const a of spec.aliases ?? []) args.push('--network-alias', a);
    for (const [k, v] of Object.entries(spec.env ?? {})) args.push('-e', `${k}=${v}`);
    for (const [k, v] of Object.entries(spec.labels ?? {})) args.push('--label', `${k}=${v}`);
    for (const p of spec.publish ?? []) args.push('-p', `127.0.0.1::${p}`);
    for (const m of spec.mounts ?? []) args.push('-v', m);
    if (spec.user) args.push('--user', spec.user);
    if (spec.memory) args.push('--memory', spec.memory);
    args.push(spec.image, ...(spec.cmd ?? []));
    return this.exec(args);
  }

  async remove(...names: string[]): Promise<void> {
    if (!names.length) return;
    try { await this.exec(['rm', '-f', '-v', ...names]); } catch { /* not there */ }
  }

  async hostPort(container: string, port: number): Promise<number> {
    const out = await this.exec(['port', container, `${port}/tcp`]);
    const line = out.split('\n').find((l) => l.startsWith('127.0.0.1')) ?? out.split('\n')[0];
    return Number(line.split(':').pop());
  }

  async running(container: string): Promise<boolean> {
    try { return (await this.exec(['inspect', container, '--format', '{{.State.Running}}'])) === 'true'; } catch { return false; }
  }

  async exitInfo(container: string): Promise<string> {
    try { return await this.exec(['inspect', container, '--format', 'exit code {{.State.ExitCode}} {{.State.Error}}']); } catch { return 'container is gone'; }
  }

  /** Names of containers matching docker ps filters. */
  async ps(filters: string[], all = true): Promise<string[]> {
    const out = await this.exec(['ps', ...(all ? ['-a'] : []), ...filters.flatMap((f) => ['--filter', f]), '--format', '{{.Names}}']);
    return out ? out.split('\n') : [];
  }

  async inspectJson<T = any>(name: string): Promise<T> {
    return JSON.parse(await this.exec(['inspect', name]))[0] as T;
  }

  /** Follow a container's logs from now (or from `since`), one callback per line. */
  follow(container: string, onLine: (line: string, stream: 'stdout' | 'stderr') => void, since?: string): ChildProcess {
    const child = spawn('docker', ['logs', '-f', ...(since ? ['--since', since] : []), container], { stdio: ['ignore', 'pipe', 'pipe'] });
    const wire = (s: NodeJS.ReadableStream, name: 'stdout' | 'stderr') => {
      let rest = '';
      s.on('data', (buf: Buffer) => {
        const parts = (rest + buf.toString()).split('\n');
        rest = parts.pop() ?? '';
        for (const p of parts) if (p.trim()) onLine(p, name);
      });
      s.on('end', () => { if (rest.trim()) onLine(rest, name); });
    };
    wire(child.stdout, 'stdout');
    wire(child.stderr, 'stderr');
    return child;
  }
}
