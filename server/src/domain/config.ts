// verilizer.yaml: shape, parsing and validation with plain-sentence errors.
import { parse as parseYaml, YAMLParseError } from 'yaml';

export type ResourceType = 'postgres' | 'sqs' | 'sns' | 's3';
export const RESOURCE_TYPES: ResourceType[] = ['postgres', 'sqs', 'sns', 's3'];
export const ENTRYPOINT_KINDS = ['http', 'sqs', 'sns', 's3', 'schedule'] as const;
export type EntrypointKind = (typeof ENTRYPOINT_KINDS)[number];

export interface ServiceConfig {
  path?: string;
  build?: string;
  dockerfile?: string;
  image?: string;
  /** Verilizer builds the Java module at `path` itself (Maven or Gradle, on the JDK the repo asks for). */
  java?: JavaServiceConfig;
  port?: number;
  health?: string;
  env: Record<string, string>;
  needs: string[];
  watch: string[];
}

export interface JavaServiceConfig {
  /** Class to start; default: found from the build file or the code. */
  main?: string;
  /** JDK feature version; default: read from the repo. */
  jdk?: number;
}

export interface ResourceConfig {
  type: ResourceType;
  seed?: string;
  subscribers?: string[];
}

export interface StubRoute {
  match: string;
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  delayMs?: number;
}

export interface StubConfig {
  env?: string;
  routes: StubRoute[];
}

export interface Preset {
  name: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface EntrypointConfig {
  id: string;
  kind: EntrypointKind;
  service?: string;
  queue?: string;
  topic?: string;
  bucket?: string;
  key?: string;
  schedule?: string;
  method?: string;
  path?: string;
  source?: string;
  presets: Preset[];
}

export interface VerilizerConfig {
  version: 1;
  services: Record<string, ServiceConfig>;
  resources: Record<string, ResourceConfig>;
  stubs: Record<string, StubConfig>;
  entrypoints: EntrypointConfig[];
  scenarios: string;
}

export type ParseResult = { ok: true; config: VerilizerConfig; errors: [] } | { ok: false; errors: string[] };

const NAME = /^[a-z0-9][a-z0-9._-]*$/i;
const PLACEHOLDER = /\$\{([^}]*)\}/g;
const PLACEHOLDER_FIELDS: Record<string, string[]> = {
  db: ['url', 'jdbcUrl', 'host', 'port', 'name', 'user', 'password'],
  queue: ['url', 'name', 'arn'],
  topic: ['arn', 'name'],
  bucket: ['name'],
  stub: ['url'],
};
const PREFIX_TYPE: Record<string, ResourceType> = { db: 'postgres', queue: 'sqs', topic: 'sns', bucket: 's3' };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Resource names carry their kind as a prefix (db.orders, queue.x, topic.x, bucket.x). */
export function resourcePrefix(type: ResourceType): string {
  return Object.entries(PREFIX_TYPE).find(([, t]) => t === type)![0];
}

export const CONFIG_FILE = 'verilizer.yaml';
/** The name before the rename to Verilizer; still read when a folder has no verilizer.yaml. */
export const OLD_CONFIG_FILE = 'verify.yaml';

/** Which config file name a folder uses: verilizer.yaml, else an existing verify.yaml, else verilizer.yaml (to create). */
export function configFileName(has: (name: string) => boolean): string {
  return !has(CONFIG_FILE) && has(OLD_CONFIG_FILE) ? OLD_CONFIG_FILE : CONFIG_FILE;
}

export function parseConfig(text: string, fileName = CONFIG_FILE): ParseResult {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    const where = e instanceof YAMLParseError && e.linePos ? ` on line ${e.linePos[0].line}` : '';
    return { ok: false, errors: [`verilizer.yaml is not valid YAML${where}: ${(e as Error).message.split('\n')[0]}`] };
  }
  return validateConfig(raw, fileName);
}

export function validateConfig(raw: unknown, fileName = CONFIG_FILE): ParseResult {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ['verilizer.yaml must be a mapping with version, services and resources.'] };
  if (raw.version !== 1) errors.push('version must be 1.');

  const services: Record<string, ServiceConfig> = {};
  const resources: Record<string, ResourceConfig> = {};
  const stubs: Record<string, StubConfig> = {};
  const entrypoints: EntrypointConfig[] = [];

  // resources first: services and entry points refer to them
  if (raw.resources !== undefined && !isObj(raw.resources)) errors.push('resources must be a mapping of name to settings.');
  for (const [name, r] of Object.entries(isObj(raw.resources) ? raw.resources : {})) {
    if (!isObj(r)) { errors.push(`Resource ${name} must be a mapping with a type.`); continue; }
    if (!RESOURCE_TYPES.includes(r.type as ResourceType)) {
      errors.push(`Resource ${name} has type ${JSON.stringify(r.type)}; use one of ${RESOURCE_TYPES.join(', ')}.`);
      continue;
    }
    const type = r.type as ResourceType;
    const prefix = resourcePrefix(type);
    if (!name.startsWith(prefix + '.') || !NAME.test(name.slice(prefix.length + 1))) {
      errors.push(`Resource ${name} is a ${type}, so its name must look like ${prefix}.<name> (letters, digits, dot, dash, underscore).`);
    }
    if (r.seed !== undefined && (typeof r.seed !== 'string' || type !== 'postgres')) errors.push(`Resource ${name}: seed must be a file path and only works for postgres.`);
    if (r.subscribers !== undefined && (!strList(r.subscribers) || type !== 'sns')) errors.push(`Resource ${name}: subscribers must be a list of queue names and only works for sns.`);
    resources[name] = { type, seed: r.seed as string | undefined, subscribers: r.subscribers as string[] | undefined };
  }
  for (const [name, r] of Object.entries(resources)) {
    for (const sub of r.subscribers ?? []) {
      if (resources[sub]?.type !== 'sqs') errors.push(`Topic ${name} lists subscriber ${sub}, but there is no sqs resource with that name.`);
    }
  }

  if (raw.stubs !== undefined && !isObj(raw.stubs)) errors.push('stubs must be a mapping of name to settings.');
  for (const [name, s] of Object.entries(isObj(raw.stubs) ? raw.stubs : {})) {
    if (!NAME.test(name)) errors.push(`Stub name ${name} may only use letters, digits, dot, dash and underscore.`);
    if (!isObj(s)) { errors.push(`Stub ${name} must be a mapping with routes.`); continue; }
    if (s.env !== undefined && (typeof s.env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.env))) errors.push(`Stub ${name}: env must be an environment variable name like PAYMENTS_URL.`);
    const routes: StubRoute[] = [];
    if (!Array.isArray(s.routes) || s.routes.length === 0) errors.push(`Stub ${name} needs at least one route, like { match: "POST /charge", status: 200 }.`);
    for (const [i, rt] of (Array.isArray(s.routes) ? s.routes : []).entries()) {
      if (!isObj(rt) || typeof rt.match !== 'string' || !/^[A-Z]+ \/\S*$/.test(rt.match)) {
        errors.push(`Stub ${name} route ${i + 1} needs match like "POST /charge" (method, space, path).`);
        continue;
      }
      if (rt.status !== undefined && (typeof rt.status !== 'number' || rt.status < 100 || rt.status > 599)) errors.push(`Stub ${name} route ${i + 1}: status must be an HTTP status number.`);
      routes.push({ match: rt.match, status: rt.status as number | undefined, body: rt.body, headers: rt.headers as Record<string, string> | undefined, delayMs: rt.delayMs as number | undefined });
    }
    stubs[name] = { env: s.env as string | undefined, routes };
  }

  if (!isObj(raw.services) || Object.keys(raw.services).length === 0) errors.push('services must list at least one service.');
  for (const [name, s] of Object.entries(isObj(raw.services) ? raw.services : {})) {
    if (!NAME.test(name) || name.includes('.')) errors.push(`Service name ${name} may only use letters, digits, dash and underscore.`);
    if (!isObj(s)) { errors.push(`Service ${name} must be a mapping.`); continue; }
    const how = ['build', 'dockerfile', 'image', 'java'].filter((k) => s[k] !== undefined);
    if (how.length !== 1) errors.push(`Service ${name} needs exactly one of build, dockerfile, image or java (it has ${how.length ? how.join(' and ') : 'none'}).`);
    const java = javaProblem(s.java);
    if (java) errors.push(`Service ${name}: ${java}`);
    for (const k of ['build', 'dockerfile', 'image', 'path', 'health']) {
      if (s[k] !== undefined && typeof s[k] !== 'string') errors.push(`Service ${name}: ${k} must be text.`);
    }
    if (s.health !== undefined && typeof s.health === 'string' && !s.health.startsWith('/')) errors.push(`Service ${name}: health must be a path starting with /.`);
    if (s.port !== undefined && (!Number.isInteger(s.port) || (s.port as number) < 1 || (s.port as number) > 65535)) errors.push(`Service ${name}: port must be a number from 1 to 65535.`);
    if (s.env !== undefined && !isObj(s.env)) errors.push(`Service ${name}: env must be a mapping of NAME: value.`);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(isObj(s.env) ? s.env : {})) {
      if (v === null || typeof v === 'object') { errors.push(`Service ${name}: env ${k} must be text, a number or true/false.`); continue; }
      env[k] = String(v);
    }
    if (s.needs !== undefined && !strList(s.needs)) errors.push(`Service ${name}: needs must be a list of names.`);
    if (s.watch !== undefined && !strList(s.watch)) errors.push(`Service ${name}: watch must be a list of path patterns.`);
    const path = typeof s.path === 'string' ? s.path.replace(/\/+$/, '') : undefined;
    services[name] = {
      path,
      build: s.build as string | undefined,
      dockerfile: s.dockerfile as string | undefined,
      image: s.image as string | undefined,
      ...(s.java !== undefined && !java ? { java: (isObj(s.java) ? { ...s.java } : {}) as JavaServiceConfig } : {}),
      port: s.port as number | undefined,
      health: s.health as string | undefined,
      env,
      needs: strList(s.needs) ? s.needs : [],
      watch: strList(s.watch) ? s.watch : path ? [`${path}/**`] : [],
    };
  }
  for (const [name, s] of Object.entries(services)) {
    for (const n of s.needs) {
      if (!resources[n] && !services[n]) errors.push(`Service ${name} needs ${n}, but there is no resource or service with that name.`);
      if (n === name) errors.push(`Service ${name} cannot need itself.`);
    }
    for (const [k, v] of Object.entries(s.env)) {
      for (const m of v.matchAll(PLACEHOLDER)) {
        const problem = placeholderProblem(m[1], resources, stubs);
        if (problem) errors.push(`Service ${name}: env ${k} uses \${${m[1]}}, ${problem}`);
      }
    }
  }

  if (raw.entrypoints !== undefined && !Array.isArray(raw.entrypoints)) errors.push('entrypoints must be a list.');
  const seen = new Set<string>();
  for (const [i, e] of (Array.isArray(raw.entrypoints) ? raw.entrypoints : []).entries()) {
    const label = isObj(e) && typeof e.id === 'string' ? `Entry point ${e.id}` : `Entry point ${i + 1}`;
    if (!isObj(e)) { errors.push(`${label} must be a mapping.`); continue; }
    if (typeof e.id !== 'string' || !NAME.test(e.id)) errors.push(`${label} needs an id (letters, digits, dot, dash, underscore).`);
    else if (seen.has(e.id)) errors.push(`${label} is listed twice; ids must be unique.`);
    else seen.add(e.id);
    if (!ENTRYPOINT_KINDS.includes(e.kind as EntrypointKind)) { errors.push(`${label} has kind ${JSON.stringify(e.kind)}; use one of ${ENTRYPOINT_KINDS.join(', ')}.`); continue; }
    const kind = e.kind as EntrypointKind;
    const refers = (key: string, type: ResourceType) => {
      if (typeof e[key] !== 'string') errors.push(`${label} is ${kind}, so it needs ${key}.`);
      else if (resources[e[key] as string]?.type !== type) errors.push(`${label} points at ${key} ${e[key]}, but there is no ${type} resource with that name.`);
    };
    if (kind === 'http' || kind === 'schedule' || e.service !== undefined) {
      if (typeof e.service !== 'string') errors.push(`${label} is ${kind}, so it needs service.`);
      else if (!services[e.service]) errors.push(`${label} points at service ${e.service}, which is not in services.`);
    }
    if (kind === 'http') {
      if (typeof e.method !== 'string' || !/^[A-Za-z]+$/.test(e.method)) errors.push(`${label} is http, so it needs method (GET, POST, ...).`);
      if (typeof e.path !== 'string' || !e.path.startsWith('/')) errors.push(`${label} is http, so it needs path starting with /.`);
      if (typeof e.service === 'string' && services[e.service] && !services[e.service].port) errors.push(`${label} calls service ${e.service}, which has no port.`);
    }
    if (kind === 'sqs') refers('queue', 'sqs');
    if (kind === 'sns') refers('topic', 'sns');
    if (kind === 's3') refers('bucket', 's3');
    const presets: Preset[] = [];
    if (e.presets !== undefined && !Array.isArray(e.presets)) errors.push(`${label}: presets must be a list.`);
    for (const [j, p] of (Array.isArray(e.presets) ? e.presets : []).entries()) {
      if (!isObj(p) || typeof p.name !== 'string' || !p.name.trim()) { errors.push(`${label}: preset ${j + 1} needs a name.`); continue; }
      if (p.headers !== undefined && !isObj(p.headers)) errors.push(`${label}: preset ${p.name} headers must be a mapping.`);
      presets.push({ name: p.name, headers: (p.headers as Record<string, string>) ?? {}, body: p.body });
    }
    entrypoints.push({
      id: e.id as string, kind,
      service: e.service as string | undefined, queue: e.queue as string | undefined, topic: e.topic as string | undefined,
      bucket: e.bucket as string | undefined, key: e.key as string | undefined, schedule: e.schedule as string | undefined,
      method: typeof e.method === 'string' ? e.method.toUpperCase() : undefined, path: e.path as string | undefined,
      source: e.source as string | undefined, presets,
    });
  }
  if (raw.scenarios !== undefined && typeof raw.scenarios !== 'string') errors.push('scenarios must be a folder path, like .verilizer/scenarios.');

  if (errors.length) return { ok: false, errors };
  return {
    ok: true, errors: [],
    config: { version: 1, services, resources, stubs, entrypoints, scenarios: (raw.scenarios as string | undefined) ?? (fileName === OLD_CONFIG_FILE ? '.verify/scenarios' : '.verilizer/scenarios') },
  };
}

function placeholderProblem(expr: string, resources: Record<string, ResourceConfig>, stubs: Record<string, StubConfig>): string | null {
  const parts = expr.split('.');
  if (parts[0] === 'secret') return parts.length === 2 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(parts[1]) ? null : 'but a secret looks like ${secret.NAME}.';
  const fields = PLACEHOLDER_FIELDS[parts[0]];
  if (!fields || parts.length < 3) return 'which is not a value Verilizer knows. Use db.X.url, db.X.jdbcUrl, queue.X.url, topic.X.arn, bucket.X.name, stub.X.url or secret.NAME.';
  const field = parts[parts.length - 1];
  const name = parts.slice(1, -1).join('.');
  if (!fields.includes(field)) return `but ${parts[0]} values are ${fields.join(', ')}.`;
  if (parts[0] === 'stub') return stubs[name] ? null : `but there is no stub named ${name}.`;
  const full = `${parts[0]}.${name}`;
  return resources[full]?.type === PREFIX_TYPE[parts[0]] ? null : `but there is no ${PREFIX_TYPE[parts[0]]} resource named ${full}.`;
}

/** Every ${...} expression used in a string. */
export function placeholders(value: string): string[] {
  return [...value.matchAll(PLACEHOLDER)].map((m) => m[1]);
}

/** Fill ${...} with values; unknown keys are left for the caller to report. */
export function fillPlaceholders(value: string, lookup: (expr: string) => string | undefined): string {
  return value.replace(PLACEHOLDER, (all, expr: string) => lookup(expr) ?? all);
}

/** Plain sentence when a service's `java` value is wrong, else null. `java: {}` (or `java: true`) means defaults. */
export function javaProblem(v: unknown): string | null {
  if (v === undefined || v === true) return null;
  if (!isObj(v)) return 'java must be a mapping like { main: com.example.App, jdk: 21 } ({} for what the repo says).';
  for (const k of Object.keys(v)) if (k !== 'main' && k !== 'jdk') return `java has an unknown key ${k} (only main and jdk).`;
  if (v.main !== undefined && (typeof v.main !== 'string' || !/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(v.main))) return 'java main must be a class name like com.example.App.';
  if (v.jdk !== undefined && (!Number.isInteger(v.jdk) || (v.jdk as number) < 8 || (v.jdk as number) > 40)) return 'java jdk must be a JDK feature version like 17 or 21.';
  return null;
}
