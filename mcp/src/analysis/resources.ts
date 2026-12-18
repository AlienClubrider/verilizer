import { configKeyAt, envRefs, nameFromEnvVar, nameFromLiteral, resolvePlaceholder, type ConfigEntry } from "./config.js";
import { baseName, finding, isCommentLine, type RepoFile } from "./files.js";
import type { ResourceKind, ResourceUse, Unknown } from "./types.js";

const RULES: Array<[ResourceKind, RegExp]> = [
  ["postgres", /jdbc:postgresql|\bpostgres(ql)?(\+\w+)?:\/\/|org\.postgresql|"pg"\s*:|from\s+['"]pg['"]|require\(\s*['"]pg['"]\s*\)|\bpsycopg|\basyncpg\b|\bpg-promise\b|image:\s*['"]?postgres/i],
  ["mysql", /jdbc:mysql|\bmysql(\+\w+)?:\/\/|\bpymysql\b|\bmysqlclient\b|"mysql2?"\s*:|from\s+['"]mysql2?|require\(\s*['"]mysql2?|mysql-connector|com\.mysql|image:\s*['"]?(mysql|mariadb)/i],
  ["sqs", /\bSqsClient\b|\bSqsAsyncClient\b|@SqsListener|\bSqsTemplate\b|client-sqs|\bsqs-consumer\b|SendMessageCommand|ReceiveMessageCommand|client\(\s*['"]sqs['"]|resource\(\s*['"]sqs['"]|starter-sqs|\bQueueUrl\b|amazonaws\.com\/\d+\/|\b[A-Z_]*QUEUE(_URL|_NAME)?\b/],
  ["sns", /\bSnsClient\b|\bSnsTemplate\b|client-sns|\bPublishCommand\b|client\(\s*['"]sns['"]|\bTopicArn\b|arn:aws:sns|starter-sns|\b[A-Z_]*TOPIC_ARN\b/],
  ["s3", /\bS3Client\b|\bS3Template\b|client-s3|PutObjectCommand|GetObjectCommand|client\(\s*['"]s3['"]|resource\(\s*['"]s3['"]|starter-s3|s3:\/\/|\b[A-Z_]*BUCKET(_NAME)?\b/],
  ["redis", /\bredis\b|\bioredis\b|\bjedis\b|\blettuce\b|RedisTemplate|image:\s*['"]?redis/i],
  ["kafka", /kafka/i],
];
const ENV_KIND: Array<[ResourceKind, RegExp]> = [
  ["sqs", /QUEUE/], ["sns", /TOPIC/], ["s3", /BUCKET/], ["redis", /REDIS/], ["kafka", /KAFKA/],
  ["postgres", /^(PG[A-Z]*|POSTGRES\w*)$/], ["mysql", /^MYSQL\w*$/],
];
const GENERIC_DB = /^(DATABASE_URL|DB_URL|DB_HOST|DB_PORT|DB_NAME|DB_USER|DB_USERNAME|DB_PASSWORD|JDBC_URL|SQLALCHEMY_DATABASE_URI|\w*_DATABASE_URL|\w*_DB_URL)$/;
const SKIP_FILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|uv\.lock)$|\.(md|txt)$/;

export interface ResourceScanInput {
  service: string;
  files: RepoFile[];
  config: Map<string, ConfigEntry>;
}

export function scanResources({ service, files, config }: ResourceScanInput, unknowns: Unknown[]): ResourceUse[] {
  const uses = new Map<string, ResourceUse>();
  const genericDb: Array<{ f: RepoFile; i: number; vars: string[]; key?: string }> = [];
  const get = (kind: ResourceKind, name?: string) => {
    const k = `${kind}|${name ?? ""}`;
    let u = uses.get(k);
    if (!u) { u = { kind, ...(name ? { name } : {}), service, envVars: [], configKeys: [], evidence: [] }; uses.set(k, u); }
    return u;
  };
  for (const f of files) {
    if (SKIP_FILES.test(f.rel) && !/requirements[^/]*\.txt$/.test(f.rel)) continue;
    const isEnvFile = /^\.env/.test(baseName(f.rel));
    f.lines.forEach((line, i) => {
      if (isCommentLine(line) && !isEnvFile) return;
      const vars = isEnvFile ? [/^\s*([A-Z][A-Z0-9_]*)\s*=/.exec(line)?.[1]].filter((x): x is string => !!x) : envRefs(line);
      const key = configKeyAt(f, i);
      let matched = false;
      for (const [kind, re] of RULES) {
        const hit = re.test(line) || vars.some((v) => ENV_KIND.some(([k, r]) => k === kind && r.test(v)));
        if (!hit) continue;
        matched = true;
        const name = resourceName(kind, line, vars, config);
        const u = get(kind, name);
        if (u.evidence.length < 6) u.evidence.push(finding(f, i));
        for (const v of vars) if (!u.envVars.includes(v) && relevantVar(kind, v)) u.envVars.push(v);
        if (key && !u.configKeys.includes(key)) u.configKeys.push(key);
      }
      if (!matched) {
        const dbVars = vars.filter((v) => GENERIC_DB.test(v));
        if (dbVars.length || (key && /^spring\.datasource\./.test(key))) genericDb.push({ f, i, vars: dbVars, key });
      }
    });
  }
  // Merge an unnamed use into the single named use of the same kind.
  for (const kind of new Set([...uses.values()].map((u) => u.kind))) {
    const named = [...uses.values()].filter((u) => u.kind === kind && u.name);
    const unnamed = uses.get(`${kind}|`);
    if (unnamed && named.length === 1) {
      const n = named[0];
      for (const e of unnamed.evidence) if (n.evidence.length < 6 && !n.evidence.some((x) => x.file === e.file && x.line === e.line)) n.evidence.push(e);
      n.envVars.push(...unnamed.envVars.filter((v) => !n.envVars.includes(v)));
      n.configKeys.push(...unnamed.configKeys.filter((v) => !n.configKeys.includes(v)));
      uses.delete(`${kind}|`);
    }
  }
  // Generic database settings: attach to the one SQL engine found, else say we could not tell.
  if (genericDb.length) {
    const engines = [...uses.values()].filter((u) => u.kind === "postgres" || u.kind === "mysql");
    const kinds = new Set(engines.map((u) => u.kind));
    if (kinds.size === 1) {
      const u = engines[0];
      for (const g of genericDb) {
        if (u.evidence.length < 6) u.evidence.push(finding(g.f, g.i));
        for (const v of g.vars) if (!u.envVars.includes(v)) u.envVars.push(v);
        if (g.key && !u.configKeys.includes(g.key)) u.configKeys.push(g.key);
      }
    } else {
      const g = genericDb[0];
      unknowns.push({
        service, what: "database engine", file: g.f.rel, line: g.i + 1,
        why: kinds.size ? "Both Postgres and MySQL appear; it is not clear which one this setting points at." : "A database is configured here but no Postgres or MySQL driver was found, so the engine is unknown.",
      });
    }
  }
  return [...uses.values()];
}

function relevantVar(kind: ResourceKind, v: string): boolean {
  if (/^(AWS_REGION|AWS_DEFAULT_REGION|PORT|NODE_ENV|LOG_LEVEL)$/.test(v)) return false;
  const own = ENV_KIND.find(([k]) => k === kind)?.[1];
  const other = ENV_KIND.filter(([k]) => k !== kind).some(([, r]) => r.test(v));
  return (own ? own.test(v) : false) || GENERIC_DB.test(v) && (kind === "postgres" || kind === "mysql") || !other && !GENERIC_DB.test(v);
}

function resourceName(kind: ResourceKind, line: string, vars: string[], config: Map<string, ConfigEntry>): string | undefined {
  if (kind === "sqs") {
    const ann = /@SqsListener\(\s*(?:value\s*=\s*|queueNames\s*=\s*)?\{?\s*"([^"]+)"/.exec(line);
    if (ann) {
      const r = resolvePlaceholder(ann[1], config);
      return r.value && !r.value.startsWith("${") ? r.value : r.envVar ? nameFromEnvVar(r.envVar) : r.configKey?.split(".").pop();
    }
  }
  if (kind === "sqs" || kind === "sns" || kind === "s3") {
    const def = /\$\{[A-Z][A-Z0-9_]*:([\w.-]+)\}/.exec(line)?.[1];
    if (def) return def;
  }
  const lit = nameFromLiteral(line);
  if (lit && (kind !== "postgres" && kind !== "mysql" || /:\/\//.test(line))) return lit;
  for (const v of vars) {
    const k = ENV_KIND.find(([, r]) => r.test(v))?.[0];
    if (k === kind && (kind === "sqs" || kind === "sns" || kind === "s3")) {
      const n = nameFromEnvVar(v);
      if (n) return n;
    }
  }
  // Spring placeholders pointing at config keys, e.g. "${app.queues.orders}"
  for (const m of line.matchAll(/\$\{([a-z][\w.\-]+)\}/g)) {
    const c = config.get(m[1]);
    if (c && (kind === "sqs" || kind === "sns" || kind === "s3")) {
      if (c.envVar) return nameFromEnvVar(c.envVar) ?? c.default;
      return c.value;
    }
  }
  return undefined;
}
