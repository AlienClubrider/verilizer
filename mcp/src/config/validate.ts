import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";

// Checks verilizer.yaml against the format in docs/CONTRACT.md. Errors are plain sentences an agent can act on.

/** What the runner can provide today (docs/CONTRACT.md). Analysis may still report mysql, redis or kafka uses. */
export const RESOURCE_TYPES = ["postgres", "sqs", "sns", "s3"] as const;
const TYPE_PREFIX: Record<string, string> = { postgres: "db", sqs: "queue", sns: "topic", s3: "bucket" };
/** Contract item 9: the only ${...} values the runner fills. */
const PLACEHOLDER_FIELDS: Record<string, string[]> = {
  db: ["url", "jdbcUrl", "host", "port", "name", "user", "password"],
  queue: ["url", "name", "arn"],
  topic: ["arn", "name"],
  bucket: ["name"],
  stub: ["url"],
};
export const ENTRY_KINDS = ["http", "sqs", "sns", "s3", "schedule"] as const;
const SERVICE_KEYS = ["path", "build", "dockerfile", "image", "java", "port", "health", "env", "needs", "watch"];
const RESOURCE_KEYS = ["type", "seed", "subscribers"];
const ENTRY_KEYS = ["id", "kind", "service", "method", "path", "queue", "topic", "bucket", "schedule", "presets", "source"];
const TOP_KEYS = ["version", "services", "resources", "stubs", "entrypoints", "scenarios"];
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const SECRET_KEY = /(PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH)/i;
const SECRET_VALUE = /AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}|\bsk_(live|test)_[A-Za-z0-9]{10,}|\bxox[abpr]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{30,}/;

export interface ValidationResult { ok: boolean; errors: string[]; warnings: string[] }

/** Exists check, so write_config can validate files it is about to write. */
export type FileExists = (repoRelPath: string) => boolean;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function validateConfigText(text: string, repoRoot?: string, exists?: FileExists): ValidationResult {
  const doc = parseDocument(text);
  if (doc.errors.length) {
    return { ok: false, errors: doc.errors.map((e) => `verilizer.yaml is not valid YAML: ${e.message.split("\n")[0]}`), warnings: [] };
  }
  return validateConfig(doc.toJS(), repoRoot, exists);
}

export function validateConfig(cfg: unknown, repoRoot?: string, exists?: FileExists): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fileExists: FileExists | undefined = exists ?? (repoRoot ? (p) => existsSync(join(repoRoot, p)) : undefined);
  if (!isObj(cfg)) return { ok: false, errors: ["verilizer.yaml must be a mapping with version, services and resources."], warnings };

  for (const k of Object.keys(cfg)) if (!TOP_KEYS.includes(k)) errors.push(`Unknown top-level key "${k}". Allowed: ${TOP_KEYS.join(", ")}.`);
  if (cfg.version !== 1) errors.push(`"version" must be 1 (found ${JSON.stringify(cfg.version)}).`);

  const resources = isObj(cfg.resources) ? cfg.resources : {};
  if (cfg.resources !== undefined && !isObj(cfg.resources)) errors.push(`"resources" must be a mapping of name to { type }.`);
  const services = isObj(cfg.services) ? cfg.services : {};
  if (!isObj(cfg.services) || Object.keys(services).length === 0) errors.push(`"services" must list at least one service.`);

  // resources
  for (const [name, r] of Object.entries(resources)) {
    const where = `Resource "${name}"`;
    if (!/^[a-z][a-z0-9]*\.[a-z0-9][a-z0-9_-]*$/.test(name)) warnings.push(`${where}: names usually look like kind.name, for example db.orders or queue.order-events.`);
    if (!isObj(r)) { errors.push(`${where} must be a mapping like { type: postgres }.`); continue; }
    for (const k of Object.keys(r)) if (!RESOURCE_KEYS.includes(k)) errors.push(`${where} has unknown key "${k}". Allowed: ${RESOURCE_KEYS.join(", ")}.`);
    if (!RESOURCE_TYPES.includes(r.type as never)) errors.push(`${where} has type ${JSON.stringify(r.type)}; it must be one of ${RESOURCE_TYPES.join(", ")}.`);
    else if (!name.startsWith(`${TYPE_PREFIX[String(r.type)]}.`)) errors.push(`${where} is ${r.type}, so its name must start with "${TYPE_PREFIX[String(r.type)]}.".`);
    if (r.seed !== undefined) {
      if (typeof r.seed !== "string") errors.push(`${where}: "seed" must be a file path.`);
      else {
        if (r.type !== "postgres") errors.push(`${where}: seed files only work for postgres.`);
        checkRepoPath(r.seed, `${where} seed`, errors, fileExists);
      }
    }
    if (r.subscribers !== undefined) {
      if (r.type !== "sns") errors.push(`${where}: only sns topics have subscribers.`);
      if (!Array.isArray(r.subscribers)) errors.push(`${where}: "subscribers" must be a list of queue names.`);
      else for (const s of r.subscribers) {
        if (!isObj(resources[String(s)])) errors.push(`${where} subscribes "${s}", which is not defined under resources.`);
        else if ((resources[String(s)] as Obj).type !== "sqs") errors.push(`${where} subscribes "${s}", which is not an sqs queue.`);
      }
    }
  }

  // services
  for (const [name, s] of Object.entries(services)) {
    const where = `Service "${name}"`;
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) errors.push(`${where}: use lowercase letters, digits, - or _ in service names.`);
    if (!isObj(s)) { errors.push(`${where} must be a mapping with path and build, dockerfile or image.`); continue; }
    for (const k of Object.keys(s)) if (!SERVICE_KEYS.includes(k)) errors.push(`${where} has unknown key "${k}". Allowed: ${SERVICE_KEYS.join(", ")}.`);
    if (typeof s.path !== "string") errors.push(`${where} needs "path", the folder of the service in the repo.`);
    else if (fileExists && !fileExists(s.path)) errors.push(`${where}: path "${s.path}" does not exist in the repo.`);
    const how = ["build", "dockerfile", "image", "java"].filter((k) => s[k] !== undefined);
    if (how.length !== 1) errors.push(`${where} needs exactly one of build (a .verilizer/ Dockerfile), dockerfile (the repo's own), image, or java (Verilizer builds a Java module itself); found ${how.length ? how.join(" and ") : "none"}.`);
    if (s.java !== undefined && s.java !== true) {
      if (!isObj(s.java)) errors.push(`${where}: "java" must be a mapping: {} for what the repo says, or { main: com.example.App, jdk: 21 }.`);
      else {
        for (const k of Object.keys(s.java)) if (k !== "main" && k !== "jdk") errors.push(`${where}: java has unknown key "${k}" (only main and jdk).`);
        if (s.java.main !== undefined && (typeof s.java.main !== "string" || !/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(s.java.main))) errors.push(`${where}: java main must be a class name like com.example.App.`);
        if (s.java.jdk !== undefined && !(Number.isInteger(s.java.jdk) && (s.java.jdk as number) >= 8 && (s.java.jdk as number) <= 40)) errors.push(`${where}: java jdk must be a JDK feature version like 17 or 21.`);
      }
    }
    if (typeof s.build === "string") {
      if (!s.build.startsWith(".verilizer/") && !s.build.startsWith(".verify/")) errors.push(`${where}: "build" points at Dockerfiles the tool wrote, so it must be under .verilizer/. Use "dockerfile" for the repo's own.`);
      checkRepoPath(s.build, `${where} build`, errors, fileExists);
    } else if (s.build !== undefined) errors.push(`${where}: "build" must be a path.`);
    if (typeof s.dockerfile === "string") checkRepoPath(s.dockerfile, `${where} dockerfile`, errors, fileExists);
    else if (s.dockerfile !== undefined) errors.push(`${where}: "dockerfile" must be a path.`);
    if (s.image !== undefined && typeof s.image !== "string") errors.push(`${where}: "image" must be a string.`);
    if (s.port !== undefined && !(Number.isInteger(s.port) && (s.port as number) > 0 && (s.port as number) < 65536)) errors.push(`${where}: "port" must be a whole number between 1 and 65535.`);
    if (s.port === undefined) warnings.push(`${where} has no port, so http entry points cannot reach it.`);
    if (s.health !== undefined && (typeof s.health !== "string" || !s.health.startsWith("/"))) errors.push(`${where}: "health" must be a path starting with /.`);
    if (s.env !== undefined) {
      if (!isObj(s.env)) errors.push(`${where}: "env" must be a mapping of NAME: value.`);
      else for (const [k, v] of Object.entries(s.env)) {
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") { errors.push(`${where}: env ${k} must be a string.`); continue; }
        const val = String(v);
        checkRefs(val, `${where} env ${k}`, resources, isObj(cfg.stubs) ? cfg.stubs : {}, errors);
        if (SECRET_KEY.test(k) && val !== "" && !/\$\{/.test(val)) errors.push(`${where}: env ${k} looks like a secret but holds a literal value. Write it as "\${secret.${k}}" so it is read from the developer's own environment.`);
        if (SECRET_VALUE.test(val)) errors.push(`${where}: env ${k} contains what looks like a real credential. Remove it and use "\${secret.${k}}".`);
      }
    }
    if (s.needs !== undefined) {
      if (!Array.isArray(s.needs)) errors.push(`${where}: "needs" must be a list of resource names.`);
      else for (const n of s.needs) if (!isObj(resources[String(n)]) && !isObj(services[String(n)])) errors.push(`${where} needs "${n}", which is not defined under resources or services.`);
    }
    if (s.watch !== undefined && !(Array.isArray(s.watch) && s.watch.every((w) => typeof w === "string"))) errors.push(`${where}: "watch" must be a list of path globs.`);
    if (s.watch === undefined) warnings.push(`${where} has no watch globs; a branch diff will not know when to deploy it.`);
  }

  // stubs
  if (cfg.stubs !== undefined) {
    if (!isObj(cfg.stubs)) errors.push(`"stubs" must be a mapping of name to { env, routes }.`);
    else for (const [name, st] of Object.entries(cfg.stubs)) {
      const where = `Stub "${name}"`;
      if (!isObj(st)) { errors.push(`${where} must be a mapping with env and routes.`); continue; }
      for (const k of Object.keys(st)) if (!["env", "routes"].includes(k)) errors.push(`${where} has unknown key "${k}". Allowed: env, routes.`);
      if (typeof st.env !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(st.env)) errors.push(`${where}: "env" must be the env var name the services read the base URL from, like PAYMENTS_URL.`);
      if (!Array.isArray(st.routes)) errors.push(`${where}: "routes" must be a list of { match, status, body }.`);
      else st.routes.forEach((r, i) => {
        if (!isObj(r) || typeof r.match !== "string" || !new RegExp(`^(${HTTP_METHODS.join("|")}|ANY) /`).test(r.match)) errors.push(`${where} route ${i + 1}: "match" must look like "POST /charge".`);
        else if (r.status !== undefined && !Number.isInteger(r.status)) errors.push(`${where} route ${i + 1}: "status" must be a number.`);
      });
    }
  }

  // entrypoints
  const ids = new Set<string>();
  if (cfg.entrypoints !== undefined && !Array.isArray(cfg.entrypoints)) errors.push(`"entrypoints" must be a list.`);
  for (const [i, e] of (Array.isArray(cfg.entrypoints) ? cfg.entrypoints : []).entries()) {
    if (!isObj(e)) { errors.push(`Entry point ${i + 1} must be a mapping.`); continue; }
    const where = `Entry point "${e.id ?? i + 1}"`;
    for (const k of Object.keys(e)) if (!ENTRY_KEYS.includes(k)) errors.push(`${where} has unknown key "${k}". Allowed: ${ENTRY_KEYS.join(", ")}.`);
    if (typeof e.id !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(e.id)) errors.push(`${where}: "id" must be lowercase letters, digits, - or _.`);
    else if (ids.has(e.id)) errors.push(`${where}: the id is used twice.`);
    else ids.add(e.id);
    if (!ENTRY_KINDS.includes(e.kind as never)) { errors.push(`${where}: "kind" must be one of ${ENTRY_KINDS.join(", ")}.`); continue; }
    const needRes = (key: string, type: string) => {
      const r = e[key];
      if (typeof r !== "string") errors.push(`${where} is a ${e.kind} entry point, so it needs "${key}".`);
      else if (!isObj(resources[r])) errors.push(`${where}: ${key} "${r}" is not defined under resources.`);
      else if ((resources[r] as Obj).type !== type) errors.push(`${where}: ${key} "${r}" is a ${(resources[r] as Obj).type}, not ${type}.`);
    };
    if (e.kind === "http") {
      if (typeof e.service !== "string" || !isObj(services[e.service])) errors.push(`${where}: "service" must name a service in services.`);
      if (typeof e.method !== "string" || !HTTP_METHODS.includes(e.method.toUpperCase())) errors.push(`${where}: "method" must be one of ${HTTP_METHODS.join(", ")}.`);
      if (typeof e.path !== "string" || !e.path.startsWith("/")) errors.push(`${where}: "path" must start with /.`);
    } else if (e.kind === "sqs") needRes("queue", "sqs");
    else if (e.kind === "sns") needRes("topic", "sns");
    else if (e.kind === "s3") needRes("bucket", "s3");
    else if (e.kind === "schedule") {
      if (typeof e.service !== "string" || !isObj(services[e.service])) errors.push(`${where}: "service" must name a service in services.`);
      warnings.push(`${where}: schedule entry points are in the format but the first runner version may not trigger them yet.`);
    }
    if (e.presets !== undefined) {
      if (!Array.isArray(e.presets)) errors.push(`${where}: "presets" must be a list of { name, headers, body }.`);
      else {
        const names = new Set<string>();
        e.presets.forEach((p, j) => {
          if (!isObj(p) || typeof p.name !== "string" || !p.name.trim()) { errors.push(`${where} preset ${j + 1} needs a "name".`); return; }
          if (names.has(p.name)) errors.push(`${where} has two presets called "${p.name}".`);
          names.add(p.name);
          for (const k of Object.keys(p)) if (!["name", "headers", "body"].includes(k)) errors.push(`${where} preset "${p.name}" has unknown key "${k}".`);
          if (p.headers !== undefined && !isObj(p.headers)) errors.push(`${where} preset "${p.name}": "headers" must be a mapping.`);
          if (isObj(p.headers)) for (const [h, v] of Object.entries(p.headers)) {
            if (/^(authorization|x-api-key|cookie)$/i.test(h) && typeof v === "string" && !/\$\{secret\./.test(v)) errors.push(`${where} preset "${p.name}": header ${h} holds a literal credential. Use "\${secret.NAME}".`);
          }
          if (SECRET_VALUE.test(JSON.stringify(p))) errors.push(`${where} preset "${p.name}" contains what looks like a real credential.`);
        });
      }
    }
  }

  if (cfg.scenarios !== undefined && (typeof cfg.scenarios !== "string" || !(cfg.scenarios.startsWith(".verilizer/") || cfg.scenarios.startsWith(".verify/")))) {
    errors.push(`"scenarios" must be a folder under .verilizer/, for example .verilizer/scenarios.`);
  }
  return { ok: errors.length === 0, errors, warnings };
}

function checkRepoPath(p: string, where: string, errors: string[], exists?: FileExists) {
  if (p.startsWith("/") || p.split("/").includes("..")) errors.push(`${where}: "${p}" must be a path inside the repo, without .. or a leading /.`);
  else if (exists && !exists(p)) errors.push(`${where}: the file "${p}" does not exist.`);
}

/** ${db.orders.url}, ${stub.payments.url}, ${secret.NAME}: only the names in contract item 9, each pointing at something defined. */
function checkRefs(val: string, where: string, resources: Obj, stubs: Obj, errors: string[]) {
  for (const m of val.matchAll(/\$\{([^}]*)\}/g)) {
    const ref = m[1];
    if (/^secret\.[A-Z][A-Z0-9_]*$/.test(ref)) continue;
    if (/^secret\./.test(ref)) { errors.push(`${where}: "\${${ref}}" — secret names must be UPPER_CASE, like \${secret.DB_PASSWORD}.`); continue; }
    const parts = ref.split(".");
    const fields = PLACEHOLDER_FIELDS[parts[0]];
    if (!fields || parts.length < 3) {
      errors.push(`${where}: "\${${ref}}" is not a value Verilizer fills. Use db.X.url|jdbcUrl|host|port|name|user|password, queue.X.url|name|arn, topic.X.arn|name, bucket.X.name, stub.X.url or secret.NAME.`);
      continue;
    }
    const field = parts[parts.length - 1];
    const name = parts.slice(1, -1).join(".");
    if (!fields.includes(field)) { errors.push(`${where}: "\${${ref}}" — ${parts[0]} values are ${fields.join(", ")}.`); continue; }
    if (parts[0] === "stub") { if (!isObj(stubs[name])) errors.push(`${where} refers to "\${${ref}}" but there is no stub "${name}".`); continue; }
    const res = `${parts[0]}.${name}`;
    if (!isObj(resources[res])) errors.push(`${where} refers to "\${${ref}}" but "${res}" is not defined under resources.`);
  }
}

export interface ScenarioStep { entrypoint: string; preset?: string; body?: unknown; expect?: unknown }

/** Checks one scenario against the config: entry points and presets must exist. */
export function validateScenario(sc: unknown, cfg: Obj): string[] {
  const errors: string[] = [];
  if (!isObj(sc)) return ["A scenario must be a mapping with name and steps."];
  if (typeof sc.name !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(sc.name)) errors.push(`Scenario name must be lowercase letters, digits, - or _.`);
  for (const k of Object.keys(sc)) if (!["name", "steps"].includes(k)) errors.push(`Scenario has unknown key "${k}". Allowed: name, steps.`);
  if (!Array.isArray(sc.steps) || sc.steps.length === 0) { errors.push(`Scenario "${sc.name}" needs at least one step.`); return errors; }
  const eps = Array.isArray(cfg.entrypoints) ? (cfg.entrypoints as Obj[]) : [];
  sc.steps.forEach((st, i) => {
    const where = `Scenario "${sc.name}" step ${i + 1}`;
    if (!isObj(st)) { errors.push(`${where} must be a mapping.`); return; }
    for (const k of Object.keys(st)) if (!["entrypoint", "preset", "body", "expect"].includes(k)) errors.push(`${where} has unknown key "${k}".`);
    const ep = eps.find((e) => e.id === st.entrypoint);
    if (!ep) { errors.push(`${where}: entry point "${st.entrypoint}" is not in verilizer.yaml.`); return; }
    if (st.preset !== undefined && !(Array.isArray(ep.presets) && (ep.presets as Obj[]).some((p) => p.name === st.preset))) errors.push(`${where}: entry point "${st.entrypoint}" has no preset "${st.preset}".`);
    if (st.expect !== undefined) {
      if (!isObj(st.expect)) errors.push(`${where}: "expect" must be a mapping.`);
      else for (const k of Object.keys(st.expect)) if (!["status", "db", "queue", "logs"].includes(k)) errors.push(`${where}: expect has unknown key "${k}". Allowed: status, db, queue, logs.`);
    }
    if (SECRET_VALUE.test(JSON.stringify(st))) errors.push(`${where} contains what looks like a real credential.`);
  });
  return errors;
}
