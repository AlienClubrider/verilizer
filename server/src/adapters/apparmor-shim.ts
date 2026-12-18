// Homelab-only dev shim. OFF unless VERILIZER_APPARMOR_SHIM=1.
//
// Some hosts (an unprivileged Proxmox LXC, for example) run Docker but cannot load AppArmor profiles, so every
// container must be started with `--security-opt apparmor=unconfined`. Verilizer does that for the containers it starts
// itself, but floci starts its own containers (the real Postgres behind RDS) through the Docker socket and has no
// setting for security options. This shim is a Docker API socket that floci is given instead of the real one: it
// forwards every call unchanged to /var/run/docker.sock and its only rewrite is adding apparmor=unconfined to
// container-create calls. Unix socket only (no TCP), owned by the current user with mode 0600, and it lives only
// while a Verilizer env is running.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

export const DOCKER_SOCKET = '/var/run/docker.sock';

/** Adds apparmor=unconfined to a container-create body. Nothing else is touched. */
export function addUnconfined(body: Buffer): Buffer {
  if (!body.length) return body;
  const spec = JSON.parse(body.toString('utf8')) as { HostConfig?: { SecurityOpt?: string[] } };
  const host = spec.HostConfig ?? (spec.HostConfig = {});
  const opts = (host.SecurityOpt ?? []).filter((o) => !o.startsWith('apparmor'));
  host.SecurityOpt = [...opts, 'apparmor=unconfined'];
  return Buffer.from(JSON.stringify(spec));
}

export function isContainerCreate(method: string | undefined, url: string | undefined): boolean {
  return method === 'POST' && /^(\/v[\d.]+)?\/containers\/create(\?|$)/.test(url ?? '');
}

export class AppArmorShim {
  private server: http.Server | null = null;
  private tunnels = new Set<net.Socket>();
  private inflight = new Set<http.ClientRequest>();
  private agent = new http.Agent({ keepAlive: false });
  constructor(readonly socketPath: string, private readonly target = DOCKER_SOCKET) {}

  get running(): boolean {
    return this.server !== null;
  }

  async start(): Promise<void> {
    if (this.server) return;
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    try { fs.unlinkSync(this.socketPath); } catch { /* not there */ }
    const server = http.createServer((req, res) => this.forward(req, res));
    server.on('upgrade', (req, socket, head) => this.tunnel(req, socket as net.Socket, head));
    server.on('connect', (req, socket, head) => this.tunnel(req, socket as net.Socket, head));
    const oldMask = process.umask(0o177);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.socketPath, () => resolve());
      });
    } finally {
      process.umask(oldMask);
    }
    fs.chmodSync(this.socketPath, 0o600);
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    for (const s of this.tunnels) s.destroy();
    this.tunnels.clear();
    for (const r of this.inflight) r.destroy();
    this.inflight.clear();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try { fs.unlinkSync(this.socketPath); } catch { /* gone */ }
  }

  private forward(req: http.IncomingMessage, res: http.ServerResponse): void {
    const create = isContainerCreate(req.method, req.url);
    const headers = { ...req.headers };
    const send = (body?: Buffer) => {
      const up = http.request({ socketPath: this.target, method: req.method, path: req.url, headers, agent: this.agent }, (ur) => {
        res.writeHead(ur.statusCode ?? 502, ur.headers);
        ur.pipe(res);
      });
      // streaming calls (logs?follow=true, events) end when the caller goes away
      this.inflight.add(up);
      up.on('close', () => this.inflight.delete(up));
      res.on('close', () => up.destroy());
      up.on('error', (e) => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: `verilizer apparmor shim: ${e.message}` }));
      });
      if (body) up.end(body);
      else req.pipe(up);
    };
    if (!create) return send();
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body: Buffer;
      try {
        body = addUnconfined(Buffer.concat(chunks));
      } catch {
        body = Buffer.concat(chunks);
      }
      headers['content-length'] = String(body.length);
      delete headers['transfer-encoding'];
      send(body);
    });
  }

  /** attach/exec hijack: replay the request head to the real socket, then pipe raw bytes both ways. */
  private tunnel(req: http.IncomingMessage, client: net.Socket, head: Buffer): void {
    const upstream = net.connect(this.target, () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    this.tunnels.add(upstream).add(client);
    const close = () => { upstream.destroy(); client.destroy(); this.tunnels.delete(upstream); this.tunnels.delete(client); };
    for (const s of [upstream, client]) { s.on('error', close); s.on('close', close); }
    upstream.on('end', close); // the daemon finished; a client may half-close and still read, so only upstream end closes
  }
}
