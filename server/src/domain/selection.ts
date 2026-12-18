// Which services a branch environment runs: those whose watch patterns match the diff, plus what they need.
import type { VerilizerConfig } from './config.js';

/** Glob to RegExp: `**` any depth, `*` within one path segment, `?` one character. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  const g = glob.replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(file: string, globs: string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(file));
}

export interface ServicePick {
  name: string;
  reason: string;
}

/**
 * changed = files changed on the branch against the default branch (null when unknown).
 * No changed file touches any service (or no diff at all): every service runs.
 */
export function pickServices(config: VerilizerConfig, changed: string[] | null): ServicePick[] {
  const names = Object.keys(config.services);
  const picked = new Map<string, string>();
  if (changed && changed.length) {
    for (const name of names) {
      const hits = changed.filter((f) => matchesAny(f, config.services[name].watch));
      if (hits.length) picked.set(name, `changed on this branch: ${hits.slice(0, 3).join(', ')}${hits.length > 3 ? ` and ${hits.length - 3} more` : ''}`);
    }
  }
  if (picked.size === 0) {
    const why = changed && changed.length ? 'no service is touched by this branch, so all run' : 'no changes against the default branch, so all run';
    return names.map((name) => ({ name, reason: why }));
  }
  // plus the services they need, transitively
  const queue = [...picked.keys()];
  while (queue.length) {
    const name = queue.shift()!;
    for (const n of config.services[name].needs) {
      if (config.services[n] && !picked.has(n)) {
        picked.set(n, `needed by ${name}`);
        queue.push(n);
      }
    }
  }
  return names.filter((n) => picked.has(n)).map((name) => ({ name, reason: picked.get(name)! }));
}

/** Resources needed by the picked services, plus subscriber queues of picked topics. */
export function pickResources(config: VerilizerConfig, services: string[]): string[] {
  const out = new Set<string>();
  for (const s of services) for (const n of config.services[s].needs) if (config.resources[n]) out.add(n);
  // resources referenced only through env placeholders still need to exist
  for (const s of services) {
    for (const v of Object.values(config.services[s].env)) {
      for (const m of v.matchAll(/\$\{(db|queue|topic|bucket)\.(.+?)\.[a-z]+\}/g)) out.add(`${m[1]}.${m[2]}`);
    }
  }
  // entry points can target any queue/topic, so every queue and topic in the file is created (they are cheap in floci)
  for (const [name, r] of Object.entries(config.resources)) if (r.type !== 'postgres') out.add(name);
  for (const name of [...out]) for (const sub of config.resources[name]?.subscribers ?? []) out.add(sub);
  return Object.keys(config.resources).filter((n) => out.has(n));
}
