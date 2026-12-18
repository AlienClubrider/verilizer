// One branch environment: its worktree, floci, the edge (AWS tap + stubs), databases, services, events and runs.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import type { ChildProcess } from 'node:child_process';
import { parseConfig, configFileName, fillPlaceholders, type VerilizerConfig, type EntrypointConfig } from '../domain/config.js';
import { pickServices, pickResources } from '../domain/selection.js';
import { EventLog, type NewEvent, type Stored } from '../domain/events.js';
import { parseLogLine } from '../domain/logline.js';
import { RunTracker, runSummary, runDetail } from '../domain/runs.js';
import { checkExpect, type Scenario } from '../domain/scenario.js';
import { cloudDefaults } from '../domain/cloud-defaults.js';
import type { Docker } from '../adapters/docker.js';
import { Floci, queueArn, topicArn, ACCOUNT, REGION } from '../adapters/floci.js';
import { DbWatcher, type DbConn } from '../adapters/postgres.js';
import * as git from '../adapters/git.js';
import { javaBuildPlan, javaBuildSecrets } from './java-build.js';

export type EnvStatus = 'starting' | 'ready' | 'failed' | 'stopped';
export interface ServiceState { name: string; status: string; port: number | null; reason: string; containerPort?: number }
export interface ResourceState { name: string; type: string; status: string; producers?: string[]; consumers?: string[]; subscribers?: string[] }

/** Which Verilizer home started a container, so two Verilizer servers on one machine never clean up each other's envs. */
export function homeTag(home: string): string {
  return crypto.createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 12);
}

export interface Runtime {
  docker: Docker;
  home: string;               // VERILIZER_HOME
  edgeScript: string;         // absolute path of edge.mjs
  flociImage: string;
  edgeImage: string;
  shimDir: string | null;     // folder holding the apparmor shim socket when the homelab shim is on
  startShim: () => Promise<void>;
  secrets: (name: string) => string | undefined;
}

export interface SendInput { entrypoint: string; headers?: Record<string, string>; body?: unknown; method?: string; path?: string; preset?: string }

const RUN_HEADER = 'x-verilizer-run-id';
const RUN_ATTR = 'verilizer-run-id';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';
export const envIdFor = (repoId: string, branch: string) => `${slug(repoId)}--${slug(branch)}`;
/** floci's resource namespace for an env: names and labels everything floci starts for it. */
export const flociNamespace = (envId: string) => 'v' + crypto.createHash('sha1').update(envId).digest('hex').slice(0, 10);

export class Environment {
  status: EnvStatus = 'starting';
  error?: string;
  services: ServiceState[] = [];
  resources: ResourceState[] = [];
  readonly events = new EventLog();
  readonly runs = new RunTracker();
  config: VerilizerConfig | null = null;
  configRoot = '';
  worktree: string;

  private prefix: string;
  private network: string;
  private ns: string;
  private floci: Floci | null = null;
  private tapUrl = '';
  private dbs = new Map<string, { watcher: DbWatcher; inNet: DbConn; seed?: string }>();
  private queueUrls = new Map<string, string>();   // resource -> url as services see it
  private followers: ChildProcess[] = [];
  private ipToService = new Map<string, string>();
  private sweeper: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(readonly id: string, readonly repo: { id: string; path: string }, readonly branch: string, private readonly rt: Runtime) {
    this.prefix = `verilizer-${id}`;
    this.network = `verilizer-${id}`;
    this.ns = flociNamespace(id);
    this.worktree = path.join(rt.home, 'worktrees', id);
  }

  view() {
    return {
      id: this.id, repo: this.repo.id, branch: this.branch, status: this.status, ...(this.error ? { error: this.error } : {}),
      services: this.services.map(({ name, status, port, reason }) => ({ name, status, port, reason })),
      resources: this.resources,
    };
  }

  private labels(extra: Record<string, string> = {}) {
    return { 'verilizer.env': this.id, 'verilizer.home': homeTag(this.rt.home), ...extra };
  }

  record(e: NewEvent): Stored {
    if (e.type !== 'service' && e.type !== 'run' && e.type !== 'env' && e.type !== 'resource') (e as { runId?: string }).runId = this.runs.attribute((e as { runId?: string }).runId);
    return this.events.push(e);
  }

  private setService(name: string, status: string, detail?: string) {
    const s = this.services.find((x) => x.name === name);
    if (s) { s.status = status; if (detail) s.reason = detail; }
    this.events.push({ type: 'service', name, status, ...(detail ? { detail } : {}) });
  }

  // ---------- start ----------
  async start(): Promise<void> {
    const t0 = Date.now();
    this.events.push({ type: 'env', status: 'starting' });
    try {
      await this.startInner();
      if (this.stopping) return;
      this.status = 'ready';
      this.events.push({ type: 'env', status: 'ready', detail: `ready in ${((Date.now() - t0) / 1000).toFixed(1)} s` });
    } catch (e) {
      if (this.stopping) return;
      this.status = 'failed';
      this.error = (e as Error).message;
      this.events.push({ type: 'env', status: 'failed', detail: this.error });
    }
  }

  private async startInner(): Promise<void> {
    const d = this.rt.docker;
    await git.addWorktree(this.repo.path, this.worktree, this.branch);
    this.loadConfig();
    const config = this.config!;
    const base = await git.defaultBranch(this.repo.path);
    const changed = await git.changedFiles(this.repo.path, base, this.branch).catch(() => null);
    const picks = pickServices(config, changed);
    const pickedNames = new Set(picks.map((p) => p.name));
    this.services = Object.entries(config.services).map(([name, s]) => {
      const p = picks.find((x) => x.name === name);
      return { name, status: p ? 'waiting' : 'skipped', port: null, reason: p ? p.reason : 'not touched by this branch', containerPort: s.port };
    });
    const resNames = pickResources(config, [...pickedNames]);
    this.resources = resNames.map((name) => {
      const r = config.resources[name];
      return { name, type: r.type, status: 'waiting', ...(r.type === 'sqs' ? { producers: [], consumers: [] } : {}), ...(r.type === 'sns' ? { subscribers: r.subscribers ?? [] } : {}) };
    });

    // builds run while floci and the resources come up
    const builds = this.buildImages([...pickedNames]);
    builds.catch(() => {});

    await d.networkCreate(this.network, this.labels());
    if (this.rt.shimDir) await this.rt.startShim();
    await this.startFloci(resNames.filter((n) => config.resources[n].type === 'postgres').length);
    await this.createResources(resNames);
    await this.startEdge();
    await builds;
    await Promise.all(picks.map((p) => this.startService(p.name)));
    this.sweeper = setInterval(() => {
      for (const r of this.runs.sweep()) this.events.push({ type: 'run', runId: r.runId, state: 'finished', entrypoint: r.entrypoint });
    }, 300);
  }

  loadConfig(): void {
    const nameIn = (dir: string) => configFileName((n) => fs.existsSync(path.join(dir, n)));
    this.configRoot = fs.existsSync(path.join(this.worktree, nameIn(this.worktree))) ? this.worktree : this.repo.path;
    const name = nameIn(this.configRoot);
    const file = path.join(this.configRoot, name);
    if (!fs.existsSync(file)) throw new Error(`There is no verilizer.yaml in ${this.repo.path} or on branch ${this.branch}.`);
    const parsed = parseConfig(fs.readFileSync(file, 'utf8'), name);
    if (!parsed.ok) throw new Error(`verilizer.yaml has problems: ${parsed.errors.join(' ')}`);
    this.config = parsed.config;
  }

  /** A path from verilizer.yaml: the branch's copy first, then the folder verilizer.yaml came from, then the user's tree. */
  resolveFile(rel: string): string {
    for (const root of [this.worktree, this.configRoot, this.repo.path]) {
      const p = path.join(root, rel);
      if (fs.existsSync(p)) return p;
    }
    throw new Error(`File ${rel} named in verilizer.yaml was not found.`);
  }

  private imageTag(service: string) {
    return `verilizer/${slug(this.repo.id)}-${slug(service)}:${slug(this.branch)}`;
  }

  private async buildImages(names: string[]): Promise<void> {
    const d = this.rt.docker;
    await d.ensureBuilder();
    for (const name of names) {
      const s = this.config!.services[name];
      if (s.image) { this.setService(name, 'pulling'); await d.pull(s.image); continue; }
      let context = path.join(this.worktree, s.path ?? '.');
      let dockerfile: string | { text: string };
      let secrets: Record<string, string> = {};
      if (s.java) {
        const plan = javaBuildPlan(this.worktree, s.path ?? '.', s.java, s.port);
        if ('problem' in plan) {
          this.setService(name, 'failed', plan.problem);
          throw new Error(`Service ${name} did not build. ${plan.problem}`);
        }
        this.setService(name, 'building', `building with ${plan.text}`);
        context = path.join(this.worktree, plan.buildRoot);
        dockerfile = { text: plan.dockerfile };
        secrets = javaBuildSecrets();
      } else {
        this.setService(name, 'building');
        dockerfile = s.build ? this.resolveFile(s.build) : this.resolveFile(s.dockerfile!);
      }
      try {
        await d.build(this.imageTag(name), context, dockerfile, { 'verilizer.repo': this.repo.id }, undefined, secrets);
      } catch (e) {
        this.setService(name, 'failed', `image build failed: ${(e as Error).message}`);
        throw new Error(`Service ${name} did not build. ${(e as Error).message}`);
      }
      this.setService(name, 'built');
    }
  }

  private async startFloci(postgresCount: number): Promise<void> {
    const d = this.rt.docker;
    const name = `${this.prefix}-floci`;
    const env: Record<string, string> = {
      FLOCI_HOSTNAME: 'aws',
      FLOCI_DOCKER_NETWORK: this.network,
      FLOCI_DOCKER_RESOURCE_NAMESPACE: this.ns,
      FLOCI_DOCKER_PUBLISHED_PORT_BIND_ADDRESS: '127.0.0.1',
      FLOCI_STORAGE_MODE: 'memory',
      FLOCI_STORAGE_PERSISTENT_PATH: '/tmp/floci',
      QUARKUS_LOG_LEVEL: 'WARN',
    };
    const mounts: string[] = [];
    if (this.rt.shimDir) {
      mounts.push(`${this.rt.shimDir}:/run/verilizer`);
      env.FLOCI_DOCKER_DOCKER_HOST = 'unix:///run/verilizer/docker.sock';
    } else if (postgresCount) {
      mounts.push('/var/run/docker.sock:/var/run/docker.sock');
    }
    const publish = [4566, ...Array.from({ length: postgresCount }, (_, i) => 7001 + i)];
    await d.run({
      name, image: this.rt.flociImage, network: this.network, aliases: ['floci'], env, mounts, publish, labels: this.labels({ 'verilizer.role': 'floci' }),
      // floci only needs to reach the shim's socket, which belongs to the user running Verilizer
      user: this.rt.shimDir ? `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}` : undefined,
      memory: '768m',
    });
    this.floci = new Floci(`http://127.0.0.1:${await d.hostPort(name, 4566)}`);
    for (let i = 0; i < 150 && !(await this.floci.healthy()); i++) await sleep(100);
    if (!(await this.floci.healthy())) throw new Error('floci did not answer within 15 s.');
  }

  private async createResources(names: string[]): Promise<void> {
    const config = this.config!;
    const floci = this.floci!;
    const status = (n: string, s: string) => { const r = this.resources.find((x) => x.name === n); if (r) r.status = s; };
    const plain = (n: string) => n.slice(n.indexOf('.') + 1);
    for (const n of names.filter((x) => config.resources[x].type === 'sqs')) {
      await floci.createQueue(plain(n));
      this.queueUrls.set(n, `http://aws:4566/${ACCOUNT}/${plain(n)}`);
      status(n, 'ready');
    }
    for (const n of names.filter((x) => config.resources[x].type === 'sns')) {
      const arn = await floci.createTopic(plain(n));
      for (const sub of config.resources[n].subscribers ?? []) await floci.subscribeQueue(arn, queueArn(plain(sub)));
      status(n, 'ready');
    }
    for (const n of names.filter((x) => config.resources[x].type === 's3')) { await floci.createBucket(plain(n)); status(n, 'ready'); }
    let i = 0;
    await Promise.all(names.filter((x) => config.resources[x].type === 'postgres').map(async (n) => {
      const slot = i++;
      status(n, 'starting');
      const dbName = plain(n).replace(/[^a-zA-Z0-9_]/g, '_');
      const user = 'verilizer';
      const password = crypto.randomBytes(12).toString('hex');
      await floci.createPostgres(plain(n).replace(/[^a-zA-Z0-9-]/g, '-'), dbName, user, password);
      const ready = await floci.waitDb(plain(n).replace(/[^a-zA-Z0-9-]/g, '-'));
      const hostPort = await this.rt.docker.hostPort(`${this.prefix}-floci`, ready.port ?? 7001 + slot);
      const backend = await this.findDbBackend(dbName);
      const inNet: DbConn = { host: backend, port: 5432, user, password, database: dbName };
      const hostConn: DbConn = { host: '127.0.0.1', port: hostPort, user, password, database: dbName };
      const watcher = new DbWatcher(hostConn, (c) => this.record({ type: 'db', resource: n, ...c }), (msg) => this.events.push({ type: 'resource', name: n, status: 'warning', detail: msg }));
      const seed = config.resources[n].seed ? fs.readFileSync(this.resolveFile(config.resources[n].seed!), 'utf8') : undefined;
      await this.retry(() => watcher.start(), 40, 250);
      if (seed) await watcher.quietly(seed).catch((e) => { throw new Error(`Seed ${config.resources[n].seed} failed on ${n}: ${(e as Error).message}`); });
      await watcher.attachTriggers();
      this.dbs.set(n, { watcher, inNet, seed });
      status(n, 'ready');
    }));
  }

  private async retry<T>(fn: () => Promise<T>, times: number, waitMs: number): Promise<T> {
    let last: unknown;
    for (let i = 0; i < times; i++) {
      try { return await fn(); } catch (e) { last = e; await sleep(waitMs); }
    }
    throw last;
  }

  /** floci's Postgres container on our network. Services connect to it directly: floci's own DB proxy does not
   *  answer clients on the Docker network (seen with floci 2.7.0), only through its published port. */
  private async findDbBackend(dbName: string): Promise<string> {
    const names = await this.rt.docker.ps([`network=${this.network}`, `name=floci-aws-${this.ns}-rds-db-`], false);
    for (const n of names) {
      const info = await this.rt.docker.inspectJson<{ Config: { Env: string[] } }>(n);
      if (info.Config.Env.includes(`POSTGRES_DB=${dbName}`)) return n;
    }
    throw new Error(`floci started database ${dbName} but its container was not found on network ${this.network}.`);
  }

  private stubPorts(): { name: string; port: number }[] {
    return Object.keys(this.config!.stubs).map((name, i) => ({ name, port: 9101 + i }));
  }

  private async startEdge(): Promise<void> {
    const d = this.rt.docker;
    const config = this.config!;
    const name = `${this.prefix}-edge`;
    const stubs = this.stubPorts().map((s) => ({ ...s, routes: config.stubs[s.name].routes }));
    const topics: Record<string, string[]> = {};
    for (const r of this.resources.filter((x) => x.type === 'sns')) {
      topics[topicArn(r.name.slice(6))] = (config.resources[r.name].subscribers ?? []).map((q) => `http://floci:4566/${ACCOUNT}/${q.slice(6)}`);
    }
    await d.run({
      name, image: this.rt.edgeImage, network: this.network, aliases: ['aws', 'stubs'], labels: this.labels({ 'verilizer.role': 'edge' }),
      env: { VERILIZER_FLOCI_URL: 'http://floci:4566', VERILIZER_STUBS: JSON.stringify(stubs), VERILIZER_TOPICS: JSON.stringify(topics), NODE_OPTIONS: '--max-old-space-size=96' },
      mounts: [`${this.rt.edgeScript}:/verilizer/edge.mjs:ro`], publish: [4566], cmd: ['node', '/verilizer/edge.mjs'], memory: '160m',
    });
    this.tapUrl = `http://127.0.0.1:${await d.hostPort(name, 4566)}`;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${this.tapUrl}/__verilizer/health`, { signal: AbortSignal.timeout(1000) })).ok) break; } catch { /* starting */ }
      await sleep(100);
    }
    this.followers.push(d.follow(name, (line, stream) => { if (stream === 'stdout') this.onEdgeLine(line); }));
  }

  private onEdgeLine(line: string): void {
    let o: any;
    try { o = JSON.parse(line); } catch { return; }
    const by = o.src ? this.ipToService.get(o.src) : undefined;
    if (o.verilizer === 'queue') {
      const resource = this.resourceForQueue(o.queue);
      if (!resource) return;
      const res = this.resources.find((r) => r.name === resource);
      if (res && by) {
        const list = o.state === 'arrived' ? res.producers : res.consumers;
        if (list && !list.includes(by)) list.push(by);
      }
      this.record({ type: 'queue', resource, messageId: o.messageId, state: o.state, body: o.body, attributes: o.attributes ?? {}, ts: o.ts, runId: o.runId ?? o.attributes?.[RUN_ATTR], ...(by ? { by } : {}) });
    } else if (o.verilizer === 'sns') {
      const resource = `topic.${o.topic}`;
      this.record({ type: 'queue', resource, messageId: o.messageId, state: 'arrived', body: o.body, attributes: o.attributes ?? {}, ts: o.ts, runId: o.runId, ...(by ? { by } : {}) });
    } else if (o.verilizer === 'stub') {
      this.record({ type: 'stub', name: o.name, request: o.request, response: o.response, ts: o.ts, runId: o.runId });
    }
  }

  private resourceForQueue(queueName: string): string | undefined {
    const n = `queue.${queueName}`;
    return this.config?.resources[n] ? n : undefined;
  }

  /** env for a service: its own env with ${...} filled, AWS pointed at floci (through the edge), stub urls. */
  serviceEnv(name: string): Record<string, string> {
    const config = this.config!;
    const s = config.services[name];
    const env = cloudDefaults('http://aws:4566', REGION);
    for (const st of this.stubPorts()) {
      const envName = config.stubs[st.name].env;
      if (envName) env[envName] = `http://stubs:${st.port}`;
    }
    const missing: string[] = [];
    for (const [k, v] of Object.entries(s.env)) {
      env[k] = fillPlaceholders(v, (expr) => {
        const val = this.placeholderValue(expr);
        if (val === undefined) missing.push(expr);
        return val;
      });
    }
    if (missing.length) throw new Error(`Service ${name}: no value for ${missing.map((m) => '${' + m + '}').join(', ')}${missing.some((m) => m.startsWith('secret.')) ? ' (secrets come from the environment Verilizer runs in)' : ''}.`);
    return env;
  }

  placeholderValue(expr: string): string | undefined {
    const parts = expr.split('.');
    const field = parts[parts.length - 1];
    const name = parts.slice(1, -1).join('.');
    switch (parts[0]) {
      case 'secret': return this.rt.secrets(parts[1]);
      case 'stub': {
        const st = this.stubPorts().find((x) => x.name === name);
        return st ? `http://stubs:${st.port}` : undefined;
      }
      case 'db': {
        const db = this.dbs.get(`db.${name}`);
        if (!db) return undefined;
        const c = db.inNet;
        return ({ url: `postgres://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`, jdbcUrl: `jdbc:postgresql://${c.host}:${c.port}/${c.database}`, host: c.host, port: String(c.port), name: c.database, user: c.user, password: c.password } as Record<string, string>)[field];
      }
      case 'queue': return ({ url: this.queueUrls.get(`queue.${name}`), name, arn: queueArn(name) } as Record<string, string | undefined>)[field];
      case 'topic': return ({ arn: topicArn(name), name } as Record<string, string>)[field];
      case 'bucket': return field === 'name' ? name : undefined;
      default: return undefined;
    }
  }

  private async startService(name: string): Promise<void> {
    const d = this.rt.docker;
    const s = this.config!.services[name];
    const container = `${this.prefix}-svc-${slug(name)}`;
    const state = this.services.find((x) => x.name === name)!;
    try {
      const env = this.serviceEnv(name);
      this.setService(name, 'starting');
      await d.run({
        name: container, image: s.image ?? this.imageTag(name), network: this.network, aliases: [name], env,
        labels: this.labels({ 'verilizer.role': 'service', 'verilizer.service': name }), publish: s.port ? [s.port] : [],
      });
      const info = await d.inspectJson<{ NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }>(container);
      const ip = info.NetworkSettings.Networks[this.network]?.IPAddress;
      if (ip) this.ipToService.set(ip, name);
      if (s.port) state.port = await d.hostPort(container, s.port);
      const follower = d.follow(container, (line) => {
        const p = parseLogLine(line);
        this.record({ type: 'log', service: name, ...p, runId: typeof p.fields.runId === 'string' ? p.fields.runId : undefined });
      });
      this.followers.push(follower);
      // The log stream ends when the container stops: a service that dies after it answered is failed, not up.
      follower.on('exit', () => void this.noticeExit(name, container));
      await this.waitHealthy(name, container, s.health, state.port);
      this.setService(name, 'ready');
    } catch (e) {
      if (state.status !== 'failed') this.setService(name, 'failed', (e as Error).message);
      throw new Error(`Service ${name} did not start: ${(e as Error).message}`);
    }
  }

  private async noticeExit(name: string, container: string): Promise<void> {
    const state = this.services.find((x) => x.name === name);
    if (this.stopping || !state || state.status !== 'ready') return;
    if (await this.rt.docker.running(container).catch(() => false)) return;
    if (this.stopping) return;
    const info = await this.rt.docker.exitInfo(container).catch(() => 'exited');
    this.setService(name, 'failed', `stopped after it started (${info}); see its last log lines`);
  }

  private async waitHealthy(name: string, container: string, health: string | undefined, port: number | null): Promise<void> {
    const d = this.rt.docker;
    const end = Date.now() + 240000;
    while (Date.now() < end) {
      if (this.stopping) return;
      if (!(await d.running(container))) {
        const last = this.events.filter((e) => e.type === 'log' && e.service === name).slice(-5).map((e) => (e as { raw: string }).raw).join(' | ');
        throw new Error(`container stopped (${await d.exitInfo(container)}). Last log lines: ${last || 'none'}`);
      }
      if (!port) { await sleep(1500); if (await d.running(container)) return; continue; }
      if (health) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}${health}`, { signal: AbortSignal.timeout(2000) });
          if (r.status < 500) return;
        } catch { /* not up yet */ }
      } else if (await tcpOpen(port)) {
        // the port is published by Docker before the app listens, so also wait for an HTTP answer of any kind
        try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) }); return; } catch { /* not yet */ }
      }
      await sleep(250);
    }
    throw new Error(`no answer on port ${port}${health ?? ''} after 4 minutes`);
  }

  // ---------- use ----------
  entrypoints(): EntrypointConfig[] {
    return this.config?.entrypoints ?? [];
  }

  async send(input: SendInput): Promise<{ runId: string; response?: { status: number; headers: Record<string, string>; body: unknown; ms: number } }> {
    if (this.status !== 'ready') throw new UserError(409, `Environment ${this.id} is ${this.status}, not ready.`);
    const ep = this.entrypoints().find((e) => e.id === input.entrypoint);
    if (!ep) throw new UserError(404, `There is no entry point ${input.entrypoint}.`);
    const preset = input.preset ? ep.presets.find((p) => p.name === input.preset) : undefined;
    if (input.preset && !preset) throw new UserError(404, `Entry point ${ep.id} has no preset ${input.preset}.`);
    const headers = { ...(preset?.headers ?? {}), ...(input.headers ?? {}) };
    const body = input.body !== undefined ? input.body : preset?.body;
    const request = { kind: ep.kind, method: input.method ?? ep.method, path: input.path ?? ep.path, queue: ep.queue, topic: ep.topic, headers, body };
    const run = this.runs.start(ep.id, request);
    this.events.push({ type: 'run', runId: run.runId, state: 'started', entrypoint: ep.id });
    const t0 = Date.now();
    try {
      let response: { status: number; headers: Record<string, string>; body: unknown; ms: number } | undefined;
      if (ep.kind === 'http') {
        const svc = this.services.find((s) => s.name === ep.service);
        if (!svc?.port || svc.status !== 'ready') throw new UserError(409, `Service ${ep.service} is not running in this environment (${svc?.reason ?? 'unknown'}).`);
        const method = (request.method ?? 'GET').toUpperCase();
        const hasBody = body !== undefined && body !== null && method !== 'GET' && method !== 'HEAD';
        const h: Record<string, string> = { ...headers, [RUN_HEADER]: run.runId };
        if (hasBody && !Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['content-type'] = typeof body === 'string' ? 'text/plain' : 'application/json';
        const r = await fetch(`http://127.0.0.1:${svc.port}${request.path ?? '/'}`, {
          method, headers: h, body: hasBody ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined, signal: AbortSignal.timeout(60000),
        });
        const text = await r.text();
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* text */ }
        response = { status: r.status, headers: Object.fromEntries(r.headers), body: parsed, ms: Date.now() - t0 };
      } else if (ep.kind === 'sqs') {
        const url = `${this.tapUrl}/${ACCOUNT}/${ep.queue!.slice(6)}`;
        const attrs: Record<string, { DataType: string; StringValue: string }> = { [RUN_ATTR]: { DataType: 'String', StringValue: run.runId } };
        for (const [k, v] of Object.entries(headers)) attrs[k] = { DataType: 'String', StringValue: String(v) };
        const r = await new Floci(this.tapUrl).sqs<{ MessageId: string }>('SendMessage', { QueueUrl: url, MessageBody: typeof body === 'string' ? body : JSON.stringify(body ?? {}), MessageAttributes: attrs });
        response = { status: 200, headers: {}, body: { messageId: r.MessageId }, ms: Date.now() - t0 };
      } else if (ep.kind === 'sns') {
        const params = new URLSearchParams({ Action: 'Publish', Version: '2010-03-31', TopicArn: topicArn(ep.topic!.slice(6)), Message: typeof body === 'string' ? body : JSON.stringify(body ?? {}) });
        const all = { [RUN_ATTR]: run.runId, ...headers };
        Object.entries(all).forEach(([k, v], i) => {
          params.set(`MessageAttributes.entry.${i + 1}.Name`, k);
          params.set(`MessageAttributes.entry.${i + 1}.Value.DataType`, 'String');
          params.set(`MessageAttributes.entry.${i + 1}.Value.StringValue`, String(v));
        });
        const r = await fetch(`${this.tapUrl}/`, {
          method: 'POST', body: params.toString(),
          headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `AWS4-HMAC-SHA256 Credential=test/20260101/${REGION}/sns/aws4_request, SignedHeaders=host, Signature=verilizer` },
        });
        const text = await r.text();
        if (!r.ok) throw new Error(`floci refused the publish: ${text.slice(0, 200)}`);
        response = { status: 200, headers: {}, body: { messageId: /<MessageId>([^<]+)/.exec(text)?.[1] }, ms: Date.now() - t0 };
      } else {
        throw new UserError(400, `Sending to ${ep.kind} entry points is not supported yet; http, sqs and sns are.`);
      }
      this.runs.responded(run.runId, response);
      return { runId: run.runId, response };
    } catch (e) {
      this.runs.responded(run.runId, { error: (e as Error).message });
      if (e instanceof UserError) throw e;
      throw new UserError(502, `Send to ${ep.id} failed: ${(e as Error).message}`);
    }
  }

  runList() {
    return this.runs.list().map(runSummary);
  }

  runView(runId: string) {
    const r = this.runs.get(runId);
    if (!r) return null;
    return runDetail(r, this.events.filter((e) => e.runId === runId || (e.type === 'run' && e.runId === runId)));
  }

  db(resource: string): DbWatcher {
    const db = this.dbs.get(resource);
    if (!db) throw new UserError(404, `There is no running database ${resource} in environment ${this.id}.`);
    return db.watcher;
  }

  async queue(resource: string): Promise<{ depth: number; history: Stored[] }> {
    const r = this.resources.find((x) => x.name === resource && (x.type === 'sqs' || x.type === 'sns'));
    if (!r) throw new UserError(404, `There is no queue or topic ${resource} in environment ${this.id}.`);
    const depth = r.type === 'sqs' && this.floci ? await this.floci.depth(`http://floci:4566/${ACCOUNT}/${resource.slice(6)}`).catch(() => 0) : 0;
    return { depth, history: this.events.filter((e) => e.type === 'queue' && e.resource === resource) };
  }

  logs(service?: string, limit = 200, before?: number): Stored[] {
    const all = this.events.filter((e) => e.type === 'log' && (!service || e.service === service) && (!before || e.id < before));
    return all.slice(-Math.max(1, Math.min(limit, 5000)));
  }

  async reset(): Promise<void> {
    if (this.status !== 'ready') throw new UserError(409, `Environment ${this.id} is ${this.status}, not ready.`);
    const floci = this.floci!;
    for (const r of this.resources) {
      if (r.type === 'sqs') await floci.purgeQueue(`http://floci:4566/${ACCOUNT}/${r.name.slice(6)}`).catch(() => {});
      if (r.type === 's3') await floci.emptyBucket(r.name.slice(7)).catch(() => {});
      if (r.type === 'sqs') { r.producers = []; r.consumers = []; }
    }
    for (const [name, db] of this.dbs) {
      try { await db.watcher.reset(db.seed); } catch (e) { throw new UserError(500, `Reset of ${name} failed: ${(e as Error).message}`); }
    }
    this.runs.clear();
    this.events.clear();
    this.events.push({ type: 'env', status: 'reset', detail: 'resources back to seed, history cleared' });
  }

  async runScenario(s: Scenario): Promise<{ pass: boolean; steps: { ok: boolean; detail: string; runId?: string }[] }> {
    const steps: { ok: boolean; detail: string; runId?: string }[] = [];
    await this.reset(); // every scenario starts from the seed, so expected ids and counts hold
    for (const [i, step] of s.steps.entries()) {
      const fromId = this.events.lastId;
      let status: number | undefined;
      let runId: string | undefined;
      try {
        const r = await this.send({ entrypoint: step.entrypoint, preset: step.preset, body: step.body, headers: step.headers, method: step.method, path: step.path });
        status = r.response?.status;
        runId = r.runId;
      } catch (e) {
        steps.push({ ok: false, detail: `step ${i + 1} could not send: ${(e as Error).message}` });
        break;
      }
      const end = Date.now() + (step.timeoutMs ?? 8000);
      let result = { ok: false, detail: '' };
      for (;;) {
        result = await checkExpect(step.expect, {
          status, events: this.events.since(fromId),
          countRows: (resource, table, where) => this.db(resource).countRows(table, where),
        });
        if (result.ok || Date.now() > end) break;
        await sleep(250);
      }
      steps.push({ ...result, runId });
      if (!result.ok) break;
    }
    return { pass: steps.length === s.steps.length && steps.every((x) => x.ok), steps };
  }

  // ---------- stop ----------
  async stop(removeWorktree = true): Promise<void> {
    this.stopping = true;
    this.status = 'stopped';
    if (this.sweeper) clearInterval(this.sweeper);
    for (const f of this.followers) f.kill('SIGTERM');
    await Promise.all([...this.dbs.values()].map((db) => db.watcher.stop()));
    this.dbs.clear();
    await removeEnvContainers(this.rt.docker, this.id, this.network);
    if (removeWorktree) await git.removeWorktree(this.repo.path, this.worktree);
    this.events.push({ type: 'env', status: 'stopped' });
  }
}

/** Every container Verilizer started for this env (by label), everything floci started for it (its namespace label)
 *  and anything else on its network; then floci's data volumes and the network. */
export async function removeEnvContainers(docker: Docker, envId: string, network: string): Promise<void> {
  const ns = flociNamespace(envId);
  const mine = await docker.ps([`label=verilizer.env=${envId}`]).catch(() => []);
  const floci = await docker.ps([`label=floci_namespace=${ns}`]).catch(() => []);
  const onNet = await docker.ps([`network=${network}`]).catch(() => []);
  await docker.remove(...new Set([...mine, ...floci, ...onNet]));
  // floci's database containers may still be shutting down; give them a moment, then drop the network
  for (let i = 0; i < 10; i++) {
    const left = await docker.ps([`network=${network}`]).catch(() => []);
    if (!left.length) break;
    await docker.remove(...left);
    await sleep(300);
  }
  const volumes = await docker.exec(['volume', 'ls', '-q', '--filter', `label=floci_namespace=${ns}`]).catch(() => '');
  if (volumes) await docker.exec(['volume', 'rm', '-f', ...volumes.split('\n')]).catch(() => '');
  await docker.networkRemove(network);
}

export class UserError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function tcpOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.setTimeout(1000);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.once('timeout', () => { s.destroy(); resolve(false); });
  });
}

