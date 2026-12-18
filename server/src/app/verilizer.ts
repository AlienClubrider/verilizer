// Use cases behind the HTTP API: repos, their config and scenarios, and branch environments.
import fs from 'node:fs';
import path from 'node:path';
import { parseDocument, isMap, isSeq } from 'yaml';
import { parseConfig, configFileName } from '../domain/config.js';
import { parseScenario, scenarioToYaml, validScenarioName, type Scenario } from '../domain/scenario.js';
import * as git from '../adapters/git.js';
import { Environment, envIdFor, homeTag, removeEnvContainers, UserError, type Runtime } from './environment.js';

export interface Repo { id: string; name: string; path: string }

export class Verilizer {
  private repos: Repo[] = [];
  private envs = new Map<string, Environment>();
  private readonly reposFile: string;

  constructor(private readonly rt: Runtime, private readonly stopShim: () => Promise<void>) {
    this.reposFile = path.join(rt.home, 'repos.json');
    try { this.repos = JSON.parse(fs.readFileSync(this.reposFile, 'utf8')); } catch { this.repos = []; }
  }

  /** Remove containers, networks and worktrees left by a previous run of the server. */
  async cleanupOrphans(): Promise<string[]> {
    const d = this.rt.docker;
    const ids = new Set<string>();
    for (const c of await d.ps([`label=verilizer.home=${homeTag(this.rt.home)}`]).catch(() => [])) {
      const info = await d.inspectJson<{ Config: { Labels: Record<string, string> } }>(c).catch(() => null);
      if (info?.Config.Labels['verilizer.env']) ids.add(info.Config.Labels['verilizer.env']);
    }
    for (const id of ids) await removeEnvContainers(d, id, `verilizer-${id}`);
    const wt = path.join(this.rt.home, 'worktrees');
    for (const dir of fs.existsSync(wt) ? fs.readdirSync(wt) : []) {
      const full = path.join(wt, dir);
      const repo = this.repos.find((r) => full.startsWith(this.rt.home) && fs.existsSync(path.join(full, '.git')) && fs.readFileSync(path.join(full, '.git'), 'utf8').includes(r.path));
      if (repo) await git.removeWorktree(repo.path, full);
      else fs.rmSync(full, { recursive: true, force: true });
    }
    return [...ids];
  }

  // ---------- repos ----------
  listRepos(): Repo[] {
    return this.repos;
  }

  repo(id: string): Repo {
    const r = this.repos.find((x) => x.id === id);
    if (!r) throw new UserError(404, `There is no repo ${id}. Add it with POST /api/repos {path}.`);
    return r;
  }

  async addRepo(p: unknown): Promise<Repo> {
    if (typeof p !== 'string' || !p.trim()) throw new UserError(400, 'Give the repo folder as path.');
    const abs = path.resolve(p.replace(/^~(?=$|\/)/, process.env.HOME ?? '~'));
    if (!fs.existsSync(abs)) throw new UserError(400, `Folder ${abs} does not exist.`);
    if (!(await git.isRepo(abs))) throw new UserError(400, `Folder ${abs} is not a git repository.`);
    const root = await git.repoRoot(abs);
    const existing = this.repos.find((r) => r.path === root);
    if (existing) return existing;
    const name = path.basename(root);
    let id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'repo';
    for (let i = 2; this.repos.some((r) => r.id === id); i++) id = `${id.replace(/-\d+$/, '')}-${i}`;
    const repo = { id, name, path: root };
    this.repos.push(repo);
    this.saveRepos();
    return repo;
  }

  private saveRepos(): void {
    fs.mkdirSync(path.dirname(this.reposFile), { recursive: true });
    fs.writeFileSync(this.reposFile, JSON.stringify(this.repos, null, 2));
  }

  async branches(id: string): Promise<{ name: string; default: boolean; changed: number }[]> {
    const repo = this.repo(id);
    const base = await git.defaultBranch(repo.path);
    const names = await git.localBranches(repo.path);
    return Promise.all(names.map(async (name) => ({ name, default: name === base, changed: (await git.changedFiles(repo.path, base, name).catch(() => [])).length })));
  }

  // ---------- config ----------
  private configFile(id: string): string {
    const dir = this.repo(id).path;
    return path.join(dir, configFileName((n) => fs.existsSync(path.join(dir, n))));
  }

  getConfig(id: string): { yaml: string; ok: boolean; errors: string[]; config?: unknown } {
    const file = this.configFile(id);
    if (!fs.existsSync(file)) throw new UserError(404, `Repo ${id} has no verilizer.yaml yet.`);
    const yaml = fs.readFileSync(file, 'utf8');
    const parsed = parseConfig(yaml);
    return parsed.ok ? { yaml, ok: true, errors: [], config: parsed.config } : { yaml, ok: false, errors: parsed.errors };
  }

  validate(yaml: unknown): { ok: boolean; errors: string[] } {
    if (typeof yaml !== 'string') return { ok: false, errors: ['Send the file text as yaml.'] };
    const r = parseConfig(yaml);
    return { ok: r.ok, errors: r.errors };
  }

  putConfig(id: string, yaml: unknown): { ok: boolean; errors: string[] } {
    const v = this.validate(yaml);
    if (!v.ok) throw new UserError(400, `verilizer.yaml was not saved: ${v.errors.join(' ')}`);
    fs.writeFileSync(this.configFile(id), yaml as string);
    return v;
  }

  /** Replace one entry point's presets in verilizer.yaml, keeping the rest of the file (comments too). */
  putPresets(id: string, entrypoint: string, presets: unknown): { presets: unknown[] } {
    if (!Array.isArray(presets) || presets.some((p) => typeof p !== 'object' || p === null || typeof (p as { name?: unknown }).name !== 'string')) {
      throw new UserError(400, 'Send presets as a list of { name, headers?, body? }.');
    }
    const file = this.configFile(id);
    if (!fs.existsSync(file)) throw new UserError(404, `Repo ${id} has no verilizer.yaml yet.`);
    const doc = parseDocument(fs.readFileSync(file, 'utf8'));
    const eps = doc.get('entrypoints');
    if (!isSeq(eps)) throw new UserError(404, `verilizer.yaml has no entry point ${entrypoint}.`);
    const node = eps.items.find((n) => isMap(n) && n.get('id') === entrypoint);
    if (!node || !isMap(node)) throw new UserError(404, `verilizer.yaml has no entry point ${entrypoint}.`);
    node.set('presets', doc.createNode(presets.map((p) => {
      const { name, headers, body } = p as { name: string; headers?: unknown; body?: unknown };
      return { name, ...(headers && Object.keys(headers).length ? { headers } : {}), ...(body !== undefined ? { body } : {}) };
    })));
    const text = doc.toString();
    const check = parseConfig(text);
    if (!check.ok) throw new UserError(400, `Presets were not saved: ${check.errors.join(' ')}`);
    fs.writeFileSync(file, text);
    for (const env of this.envs.values()) if (env.repo.id === id && env.config) {
      const ep = env.config.entrypoints.find((e) => e.id === entrypoint);
      const fresh = check.config.entrypoints.find((e) => e.id === entrypoint);
      if (ep && fresh) ep.presets = fresh.presets;
    }
    return { presets: check.config.entrypoints.find((e) => e.id === entrypoint)!.presets };
  }

  // ---------- scenarios ----------
  private scenarioDir(id: string): string {
    const repo = this.repo(id);
    let dir = '.verilizer/scenarios';
    try {
      const file = this.configFile(id);
      const parsed = parseConfig(fs.readFileSync(file, 'utf8'), path.basename(file));
      if (parsed.ok) dir = parsed.config.scenarios;
    } catch { /* default */ }
    const full = path.resolve(repo.path, dir);
    if (!full.startsWith(repo.path + path.sep)) throw new UserError(400, 'scenarios must be a folder inside the repo.');
    return full;
  }

  listScenarios(id: string): Scenario[] {
    const dir = this.scenarioDir(id);
    if (!fs.existsSync(dir)) return [];
    const out: Scenario[] = [];
    for (const f of fs.readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)).sort()) {
      const name = f.replace(/\.ya?ml$/, '');
      const r = parseScenario(name, fs.readFileSync(path.join(dir, f), 'utf8'));
      if (r.ok) out.push(r.scenario);
    }
    return out;
  }

  getScenario(id: string, name: string): Scenario {
    if (!validScenarioName(name)) throw new UserError(400, `Scenario name ${name} may only use letters, digits, space, dot, dash and underscore.`);
    const dir = this.scenarioDir(id);
    const file = [`${name}.yaml`, `${name}.yml`].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
    if (!file) throw new UserError(404, `There is no scenario ${name}.`);
    const r = parseScenario(name, fs.readFileSync(file, 'utf8'));
    if (!r.ok) throw new UserError(400, r.errors.join(' '));
    return r.scenario;
  }

  putScenario(id: string, name: string, body: unknown): Scenario {
    if (!validScenarioName(name)) throw new UserError(400, `Scenario name ${name} may only use letters, digits, space, dot, dash and underscore.`);
    const input = typeof body === 'object' && body !== null && 'yaml' in body ? (body as { yaml: unknown }).yaml : body;
    const r = parseScenario(name, input);
    if (!r.ok) throw new UserError(400, r.errors.join(' '));
    const dir = this.scenarioDir(id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.yaml`), scenarioToYaml(r.scenario));
    return r.scenario;
  }

  // ---------- environments ----------
  listEnvs() {
    return [...this.envs.values()].map((e) => e.view());
  }

  env(id: string): Environment {
    const e = this.envs.get(id);
    if (!e) throw new UserError(404, `There is no environment ${id}.`);
    return e;
  }

  async startEnv(repoId: unknown, branch: unknown): Promise<Environment> {
    if (typeof repoId !== 'string' || typeof branch !== 'string') throw new UserError(400, 'Give repo (its id) and branch.');
    const repo = this.repo(repoId);
    if (!(await git.localBranches(repo.path)).includes(branch)) throw new UserError(404, `Repo ${repoId} has no branch ${branch}.`);
    const id = envIdFor(repo.id, branch);
    const existing = this.envs.get(id);
    if (existing && (existing.status === 'starting' || existing.status === 'ready')) return existing;
    if (existing) { await existing.stop(); this.envs.delete(id); }
    const env = new Environment(id, repo, branch, this.rt);
    this.envs.set(id, env);
    env.start().catch(() => {});
    return env;
  }

  async deleteEnv(id: string): Promise<void> {
    const env = this.env(id);
    this.envs.delete(id);
    await env.stop();
    if (this.envs.size === 0) await this.stopShim();
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.envs.keys()]) await this.deleteEnv(id).catch(() => {});
  }

  /** Scenario run in an env; the scenario is read from the env's repo. */
  async runScenario(envId: string, name: string) {
    const env = this.env(envId);
    return env.runScenario(this.getScenario(env.repo.id, name));
  }
}
