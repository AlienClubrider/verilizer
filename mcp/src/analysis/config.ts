import type { RepoFile } from "./files.js";

const ENV_PATTERNS: RegExp[] = [
  /process\.env\.([A-Z][A-Z0-9_]*)/g,
  /process\.env\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g,
  /os\.environ\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g,
  /os\.environ\.get\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g,
  /os\.getenv\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g,
  /System\.getenv\(\s*"([A-Z][A-Z0-9_]*)"/g,
  /os\.Getenv\(\s*"([A-Z][A-Z0-9_]*)"/g,
  /\$\{([A-Z][A-Z0-9_]*)(?::[^}]*)?\}/g, // ${X} / ${X:default} in properties, yaml, Dockerfiles
];

/** Env var names referenced on one line. */
export function envRefs(line: string): string[] {
  const out = new Set<string>();
  for (const re of ENV_PATTERNS) for (const m of line.matchAll(re)) out.add(m[1]);
  return [...out];
}

export function isConfigFile(rel: string): boolean {
  return /(^|\/)(application|bootstrap)[^/]*\.(properties|ya?ml)$/.test(rel);
}

/** Dotted config key of a line in a properties or yaml config file, or undefined. */
export function configKeyAt(f: RepoFile, idx: number): string | undefined {
  const line = f.lines[idx];
  if (f.rel.endsWith(".properties")) {
    const m = /^\s*([\w.\-\[\]]+)\s*[=:]/.exec(line);
    return m?.[1];
  }
  if (!/\.ya?ml$/.test(f.rel)) return undefined;
  const m = /^(\s*)([\w.\-]+):/.exec(line);
  if (!m) return undefined;
  const path = [m[2]];
  let indent = m[1].length;
  for (let i = idx - 1; i >= 0 && indent > 0; i--) {
    const p = /^(\s*)([\w.\-]+):\s*(#.*)?$/.exec(f.lines[i]);
    if (p && p[1].length < indent) { path.unshift(p[2]); indent = p[1].length; }
  }
  return path.join(".");
}

export interface ConfigEntry { value: string; envVar?: string; default?: string; file: string; line: number }

/** key -> value for a service's application*.properties / *.yml files. */
export function readServiceConfig(files: RepoFile[]): Map<string, ConfigEntry> {
  const map = new Map<string, ConfigEntry>();
  for (const f of files) {
    if (!isConfigFile(f.rel)) continue;
    f.lines.forEach((line, i) => {
      const key = configKeyAt(f, i);
      if (!key) return;
      const value = (f.rel.endsWith(".properties") ? line.replace(/^[^=:]*[=:]/, "") : line.replace(/^\s*[\w.\-]+:/, "")).trim().replace(/^["']|["']$/g, "");
      if (!value) return;
      const ph = /\$\{([A-Z][A-Z0-9_]*)(?::([^}]*))?\}/.exec(value);
      if (!map.has(key)) map.set(key, { value, envVar: ph?.[1], default: ph?.[2], file: f.rel, line: i + 1 });
    });
  }
  return map;
}

/** Resolves "${X}", "${X:def}" or "${a.b.c}" (Spring placeholders) to env var / config key / literal. */
export function resolvePlaceholder(s: string, config: Map<string, ConfigEntry>): { envVar?: string; configKey?: string; value?: string } {
  const m = /^\$\{([^}:]+)(?::([^}]*))?\}$/.exec(s.trim());
  if (!m) return { value: s };
  if (/^[A-Z][A-Z0-9_]*$/.test(m[1])) return { envVar: m[1], value: m[2] };
  const c = config.get(m[1]);
  return { configKey: m[1], envVar: c?.envVar, value: c ? (c.envVar ? c.default : c.value) : m[2] };
}

/** ORDER_EVENTS_QUEUE_URL -> order-events. Empty when the var is generic (QUEUE_URL). */
export function nameFromEnvVar(v: string): string | undefined {
  const n = v.replace(/_(QUEUE_URL|QUEUE_NAME|QUEUE|TOPIC_ARN|TOPIC_NAME|TOPIC|BUCKET_NAME|BUCKET|URL|ARN|NAME)$/, "").replace(/^(SQS|SNS|S3|AWS)_/, "");
  if (!n || n === v || /^(SQS|SNS|S3|AWS|DB|DATABASE|REDIS|KAFKA)$/.test(n)) return undefined;
  return n.toLowerCase().replace(/_/g, "-");
}

/** Name at the end of an SQS URL / SNS ARN / s3:// URL / JDBC URL. */
export function nameFromLiteral(s: string): string | undefined {
  const m = /amazonaws\.com\/\d+\/([\w-]+)|\/\d{12}\/([\w-]+)|arn:aws:sns:[^:]*:[^:]*:([\w-]+)|s3:\/\/([\w.-]+)|(?:jdbc:)?(?:postgres(?:ql)?|mysql)[^/]*:\/\/[^/]+\/([\w-]+)/.exec(s);
  return m ? (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]) : undefined;
}
