// Parse one log line into level, message and fields. Formats: json, logfmt, text.
export type LogFormat = 'json' | 'logfmt' | 'text';

export interface ParsedLog {
  level: string;
  message: string;
  fields: Record<string, unknown>;
  raw: string;
  format: LogFormat;
}

const LEVEL_KEYS = ['level', 'lvl', 'severity', 'log.level', 'loglevel'];
const MESSAGE_KEYS = ['message', 'msg', 'text', 'event'];
const TIME_KEYS = ['time', 'timestamp', 'ts', '@timestamp', 'date'];
const PINO_LEVELS: Record<number, string> = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };

export function normalizeLevel(v: unknown): string {
  if (typeof v === 'number') return PINO_LEVELS[v] ?? 'info';
  const s = String(v ?? '').toLowerCase();
  if (/^(trace|finest|finer)$/.test(s)) return 'trace';
  if (/^(debug|fine|dbug)$/.test(s)) return 'debug';
  if (/^(info|information|notice|informational)$/.test(s)) return 'info';
  if (/^(warn|warning)$/.test(s)) return 'warn';
  if (/^(error|err|severe)$/.test(s)) return 'error';
  if (/^(fatal|crit|critical|panic|emerg|alert)$/.test(s)) return 'fatal';
  return 'info';
}

function pick(obj: Record<string, unknown>, keys: string[]): [string, unknown] | undefined {
  for (const k of keys) if (obj[k] !== undefined) return [k, obj[k]];
  return undefined;
}

/** logfmt: key=value key2="quoted value" flag. Returns null when the line is not logfmt. */
export function parseLogfmt(line: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  const re = /\s*([A-Za-z0-9_.@-]+)(?:=("(?:[^"\\]|\\.)*"|[^\s"]*))?/y;
  let pairs = 0;
  let pos = 0;
  while (pos < line.length) {
    re.lastIndex = pos;
    const m = re.exec(line);
    if (!m || m[0].length === 0) return null;
    pos = re.lastIndex;
    if (m[2] === undefined) out[m[1]] = 'true';
    else {
      pairs++;
      out[m[1]] = m[2].startsWith('"') ? m[2].slice(1, -1).replace(/\\(.)/g, '$1') : m[2];
    }
    if (pos < line.length && !/\s/.test(line[pos])) return null;
  }
  return pairs >= 2 ? out : null;
}

const TEXT_LEVEL = /\b(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|SEVERE|CRITICAL)\b/;

export function parseLogLine(raw: string): ParsedLog {
  const line = raw.replace(/\r$/, '');
  const trimmed = line.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const fields = { ...obj };
        const lv = pick(obj, LEVEL_KEYS);
        const msg = pick(obj, MESSAGE_KEYS);
        if (lv) delete fields[lv[0]];
        if (msg) delete fields[msg[0]];
        const t = pick(obj, TIME_KEYS);
        if (t) delete fields[t[0]];
        return { level: normalizeLevel(lv?.[1]), message: msg ? String(msg[1]) : '', fields, raw: line, format: 'json' };
      }
    } catch { /* not json */ }
  }
  const kv = parseLogfmt(trimmed);
  if (kv && (pick(kv, MESSAGE_KEYS) || pick(kv, LEVEL_KEYS))) {
    const fields: Record<string, unknown> = { ...kv };
    const lv = pick(kv, LEVEL_KEYS);
    const msg = pick(kv, MESSAGE_KEYS);
    if (lv) delete fields[lv[0]];
    if (msg) delete fields[msg[0]];
    const t = pick(kv, TIME_KEYS);
    if (t) delete fields[t[0]];
    return { level: normalizeLevel(lv?.[1]), message: msg ? String(msg[1]) : '', fields, raw: line, format: 'logfmt' };
  }
  const lv = TEXT_LEVEL.exec(line);
  return { level: lv ? normalizeLevel(lv[1]) : 'info', message: line, fields: {}, raw: line, format: 'text' };
}
