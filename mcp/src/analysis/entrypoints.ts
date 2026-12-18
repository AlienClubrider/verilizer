import { envRefs, nameFromEnvVar, nameFromLiteral, resolvePlaceholder, type ConfigEntry } from "./config.js";
import { dirOf, finding, isCommentLine, joinRel, type RepoFile } from "./files.js";
import type { EntryPoint, Unknown } from "./types.js";

export interface EntryScanInput {
  service: string;
  dir: string;
  files: RepoFile[];
  config: Map<string, ConfigEntry>;
}

const HTTP_METHODS = "get|post|put|patch|delete|head|options|all";

export function scanEntryPoints(input: EntryScanInput, unknowns: Unknown[]): EntryPoint[] {
  const out: EntryPoint[] = [];
  out.push(...springEntries(input, unknowns));
  out.push(...nodeEntries(input, unknowns));
  out.push(...pythonEntries(input, unknowns));
  return out;
}

const joinPath = (a: string, b: string) => {
  const p = `${a.replace(/\/+$/, "")}/${b.replace(/^\/+/, "")}`.replace(/\/+$/, "");
  return p.startsWith("/") ? p || "/" : `/${p}`;
};

function ep(f: RepoFile, i: number, service: string, rest: Omit<EntryPoint, "service" | "file" | "line" | "text">): EntryPoint {
  const { file, line, text } = finding(f, i);
  return { ...rest, service, file, line, text } as EntryPoint;
}

function firstString(s: string): string | undefined {
  return /(?:value|path|url)?\s*=?\s*\{?\s*"([^"]*)"/.exec(s)?.[1];
}

/** The next method/function name after line i. */
function nextHandler(f: RepoFile, i: number, re: RegExp): string | undefined {
  for (let j = i + 1; j < Math.min(f.lines.length, i + 8); j++) {
    const m = re.exec(f.lines[j]);
    if (m) return m[1];
  }
  return undefined;
}

// ---------- Java / Spring ----------
/** Name of the Java method a line sits in (the nearest method header above it). */
function enclosingMethod(f: RepoFile, i: number): string | undefined {
  for (let j = i; j >= 0; j--) {
    const m = /^\s*(?:(?:public|protected|private|static|final|synchronized)\s+)*[\w<>\[\],.? ]+\s+(\w+)\s*\([^;]*\)\s*(?:throws [\w., ]+)?\s*\{?\s*$/.exec(f.lines[j]);
    if (m && !/^(if|for|while|switch|catch|return|new)$/.test(m[1])) return m[1];
  }
  return undefined;
}

function springEntries({ service, files, config }: EntryScanInput, unknowns: Unknown[]): EntryPoint[] {
  const out: EntryPoint[] = [];
  const javaHandler = /(?:public|protected|private|void|\w+>?)\s+(\w+)\s*\(/;
  for (const f of files.filter((x) => /\.(java|kt)$/.test(x.rel))) {
    let prefix = "";
    let pending: string[] = [];
    f.lines.forEach((line, i) => {
      const t = line.trim();
      if (t.startsWith("@")) pending.push(t);
      else if (/\b(class|interface)\s+\w+/.test(t)) {
        const rm = pending.find((a) => a.startsWith("@RequestMapping"));
        prefix = rm ? firstString(rm.slice(rm.indexOf("("))) ?? "" : "";
        pending = [];
      } else if (t && !t.startsWith("//")) pending = [];

      const map = /^@(Get|Post|Put|Patch|Delete|Request)Mapping\b(.*)$/.exec(t);
      if (map && !/\b(class|interface)\b/.test(f.lines[i + 1] ?? "") && !nextIsClass(f, i)) {
        const args = map[2];
        const method = map[1] === "Request" ? (/RequestMethod\.(\w+)/.exec(args)?.[1] ?? "ANY") : map[1].toUpperCase();
        const lit = args.includes("(") ? firstString(args) : "";
        const unsure = lit === undefined && /\(\s*\w/.test(args) ? "Path comes from a constant, not a literal." : undefined;
        out.push(ep(f, i, service, { kind: "http", method, path: joinPath(prefix, lit ?? ""), handler: nextHandler(f, i, javaHandler), ...(unsure ? { unsure } : {}) }));
        return;
      }
      const sqs = /^@SqsListener\((.*)\)/.exec(t);
      if (sqs) {
        const raw = firstString(sqs[1]);
        const r = raw ? resolvePlaceholder(raw, config) : {};
        const queue = r.value && !r.value.startsWith("${") ? r.value : r.envVar ? nameFromEnvVar(r.envVar) ?? r.envVar : r.configKey;
        const e = ep(f, i, service, { kind: "sqs", queue, handler: nextHandler(f, i, javaHandler) });
        if (!queue || r.envVar && !r.value) e.unsure = `Queue name comes from ${r.envVar ? `env var ${r.envVar}` : "a non-literal value"}.`;
        out.push(e);
        return;
      }
      const kafka = /^@KafkaListener\((.*)\)/.exec(t);
      if (kafka) {
        const raw = /topics\s*=\s*\{?\s*"([^"]+)"/.exec(kafka[1])?.[1] ?? firstString(kafka[1]);
        const r = raw ? resolvePlaceholder(raw, config) : {};
        out.push(ep(f, i, service, { kind: "kafka", topic: r.value ?? r.envVar ?? raw, handler: nextHandler(f, i, javaHandler) }));
        return;
      }
      // a plain main class on the JDK's own HTTP server: every method of the path goes to one handler
      const ctx = /\.createContext\(\s*"(\/[^"]*)"/.exec(t);
      if (ctx && !isCommentLine(t)) {
        out.push(ep(f, i, service, { kind: "http", method: "ANY", path: ctx[1], handler: enclosingMethod(f, i) ?? "createContext handler", unsure: "JDK HttpServer context: one handler takes every method; send the method it checks for, or GET." }));
        return;
      }
      const sch = /^@Scheduled\((.*)\)/.exec(t);
      if (sch) {
        const s = /cron\s*=\s*"([^"]+)"/.exec(sch[1])?.[1] ?? /(fixed(?:Rate|Delay)(?:String)?\s*=\s*"?[^,)"]+"?)/.exec(sch[1])?.[1] ?? sch[1];
        out.push(ep(f, i, service, { kind: "schedule", schedule: s, handler: nextHandler(f, i, javaHandler) }));
      }
    });
  }
  void unknowns;
  return out;
}

function nextIsClass(f: RepoFile, i: number): boolean {
  for (let j = i + 1; j < Math.min(f.lines.length, i + 6); j++) {
    const t = f.lines[j].trim();
    if (t.startsWith("@")) continue;
    return /\b(class|interface)\s+\w+/.test(t);
  }
  return false;
}

// ---------- Node (Express, Fastify, Koa router) ----------
const NOT_ROUTERS = /^(axios|http|https|got|request|superagent|fetch|client|api|redis|cache|map|req|res|reply|request|headers|params|query|searchParams|url|config|db|pool|knex|this|process|env|object|Object|JSON|Reflect|store|session|cookies|ctx|s3|sqs|sns|kafka|consumer|producer)$/;

function resolveImport(f: RepoFile, ident: string, byRel: Map<string, RepoFile>): string | undefined {
  for (const line of f.lines) {
    const m = new RegExp(`(?:const|let|var|import)\\s+\\{?\\s*${ident}\\s*\\}?\\s*(?:=\\s*require\\(|from\\s*)\\s*['"](\\.[^'"]+)['"]`).exec(line);
    if (m) {
      const base = joinRel(dirOf(f.rel), m[1]).split("/").reduce<string[]>((acc, s) => (s === ".." ? acc.slice(0, -1) : s === "." ? acc : [...acc, s]), []).join("/");
      for (const cand of [base, `${base}.js`, `${base}.ts`, `${base}.mjs`, `${base}/index.js`, `${base}/index.ts`, base.replace(/\.js$/, ".ts")]) if (byRel.has(cand)) return cand;
    }
  }
  return undefined;
}

function nodeEntries({ service, files }: EntryScanInput, unknowns: Unknown[]): EntryPoint[] {
  const out: EntryPoint[] = [];
  const js = files.filter((x) => /\.(js|mjs|cjs|ts|mts|cts)$/.test(x.rel) && !/\.(test|spec|d)\.[mc]?[jt]s$/.test(x.rel));
  const byRel = new Map(js.map((f) => [f.rel, f]));
  // Mounts: app.use('/orders', ordersRouter) / app.register(plugin, { prefix: '/orders' })
  const prefixes = new Map<string, string>();
  for (const f of js) {
    f.lines.forEach((line) => {
      const use = /\.use\(\s*['"`](\/[^'"`]*)['"`]\s*,\s*(?:require\(\s*['"](\.[^'"]+)['"]\s*\)|(\w+))/.exec(line);
      const reg = /\.register\(\s*(?:import\(\s*['"](\.[^'"]+)['"]\s*\)|require\(\s*['"](\.[^'"]+)['"]\s*\)|(\w+))\s*,\s*\{[^}]*prefix\s*:\s*['"`](\/[^'"`]*)['"`]/.exec(line);
      let target: string | undefined; let prefix: string | undefined;
      if (use) {
        prefix = use[1];
        target = use[2] ? resolveRelPath(f, use[2], byRel) : resolveImport(f, use[3], byRel);
      } else if (reg) {
        prefix = reg[4];
        target = reg[1] || reg[2] ? resolveRelPath(f, (reg[1] || reg[2])!, byRel) : resolveImport(f, reg[3], byRel);
      }
      if (prefix && target) prefixes.set(target, prefix);
    });
  }
  const routeRe = new RegExp(`\\b(\\w+)\\.(${HTTP_METHODS})\\(\\s*(['"\`])(\\/[^'"\`]*)\\3\\s*,`);
  const dynRouteRe = new RegExp(`\\b(app|router|server|fastify|api|routes)\\.(${HTTP_METHODS})\\(\\s*([A-Za-z_][\\w.]*)\\s*,`);
  for (const f of js) {
    const axiosClients = new Set(f.lines.map((l) => /(?:const|let|var)\s+(\w+)\s*=\s*axios\.create\(/.exec(l)?.[1]).filter(Boolean) as string[]);
    const prefix = prefixes.get(f.rel) ?? "";
    f.lines.forEach((line, i) => {
      if (isCommentLine(line)) return;
      const m = routeRe.exec(line);
      if (m && !NOT_ROUTERS.test(m[1]) && !axiosClients.has(m[1])) {
        const handler = /,\s*(?:\w+\s*,\s*)*([A-Za-z_]\w*)\s*\)\s*;?\s*$/.exec(line)?.[1];
        out.push(ep(f, i, service, { kind: "http", method: m[2] === "all" ? "ANY" : m[2].toUpperCase(), path: joinPath(prefix, m[4]), handler: handler ?? "inline" }));
        return;
      }
      const d = dynRouteRe.exec(line);
      if (d) {
        out.push(ep(f, i, service, { kind: "http", method: d[2].toUpperCase(), path: undefined, handler: "inline", unsure: `Path comes from the variable ${d[3]}.` }));
        unknowns.push({ service, what: "route path", why: `The path is the variable ${d[3]}, not a literal.`, file: f.rel, line: i + 1 });
        return;
      }
      if (/\.route\(\s*\{/.test(line)) {
        const block = f.lines.slice(i, i + 8).join(" ");
        const method = /method\s*:\s*['"](\w+)['"]/.exec(block)?.[1];
        const url = /url\s*:\s*['"](\/[^'"]*)['"]/.exec(block)?.[1];
        if (method && url) out.push(ep(f, i, service, { kind: "http", method: method.toUpperCase(), path: joinPath(prefix, url), handler: /handler\s*:\s*(\w+)/.exec(block)?.[1] ?? "inline" }));
        return;
      }
      // Queue / topic listeners
      if (/Consumer\.create\(|ReceiveMessageCommand\(/.test(line)) {
        const block = f.lines.slice(i, i + 6).join(" ");
        const m2 = /(?:queueUrl|QueueUrl)\s*:\s*([^,}\n]+)/.exec(block);
        const vars = m2 ? envRefs(m2[1]) : [];
        const lit = m2 ? nameFromLiteral(m2[1]) : undefined;
        const queue = lit ?? (vars[0] ? nameFromEnvVar(vars[0]) ?? vars[0] : undefined);
        const e = ep(f, i, service, { kind: "sqs", queue, handler: /handleMessage\s*:\s*(\w+)/.exec(block)?.[1] });
        if (!lit) e.unsure = vars[0] ? `Queue comes from env var ${vars[0]}.` : "Queue URL could not be traced.";
        out.push(e);
        return;
      }
      const ks = /\.subscribe\(\s*\{\s*topics?\s*:\s*\[?\s*['"]([^'"]+)['"]/.exec(line);
      if (ks) { out.push(ep(f, i, service, { kind: "kafka", topic: ks[1] })); return; }
      const cron = /(?:cron\.schedule|schedule\.scheduleJob|new\s+CronJob)\(\s*['"]([^'"]+)['"]\s*,\s*(\w+)?/.exec(line);
      if (cron) out.push(ep(f, i, service, { kind: "schedule", schedule: cron[1], handler: cron[2] ?? "inline" }));
    });
  }
  return out;
}

function resolveRelPath(f: RepoFile, spec: string, byRel: Map<string, RepoFile>): string | undefined {
  const base = joinRel(dirOf(f.rel), spec).split("/").reduce<string[]>((acc, s) => (s === ".." ? acc.slice(0, -1) : s === "." ? acc : [...acc, s]), []).join("/");
  for (const c of [base, `${base}.js`, `${base}.ts`, `${base}/index.js`, `${base}/index.ts`, base.replace(/\.js$/, ".ts")]) if (byRel.has(c)) return c;
  return undefined;
}

// ---------- Python (FastAPI, Flask) ----------
function pythonEntries({ service, dir, files }: EntryScanInput, unknowns: Unknown[]): EntryPoint[] {
  const out: EntryPoint[] = [];
  const py = files.filter((x) => x.rel.endsWith(".py") && !/(^|\/)tests?\/|test_[^/]*\.py$/.test(x.rel));
  const byRel = new Map(py.map((f) => [f.rel, f]));
  // Own prefixes: router = APIRouter(prefix="/x") / bp = Blueprint("x", __name__, url_prefix="/x")
  const ownPrefix = new Map<string, string>(); // "file|var" -> prefix
  // Mount prefixes: app.include_router(items.router, prefix="/x") / app.register_blueprint(bp, url_prefix="/x")
  const mountPrefix = new Map<string, string>();
  for (const f of py) {
    f.lines.forEach((line) => {
      const own = /^(\w+)\s*=\s*(?:APIRouter|Blueprint)\(.*?(?:url_)?prefix\s*=\s*["']([^"']*)["']/.exec(line);
      if (own) ownPrefix.set(`${f.rel}|${own[1]}`, own[2]);
      const inc = /\.(?:include_router|register_blueprint)\(\s*([\w.]+)\s*(?:,.*?(?:url_)?prefix\s*=\s*["']([^"']*)["'])?/.exec(line);
      if (inc) {
        const target = resolvePyRef(f, inc[1], byRel, dir);
        if (target) mountPrefix.set(target, inc[2] ?? "");
        else unknowns.push({ service, what: "router prefix", why: `Could not find where ${inc[1]} is defined, so its routes may be missing a prefix.`, file: f.rel, line: f.lines.indexOf(line) + 1 });
      }
    });
  }
  const deco = /^\s*@(\w+)\.(get|post|put|patch|delete|route|api_route)\(\s*(?:(["'])([^"']*)\3|([A-Za-z_][\w.]*))(.*)$/;
  for (const f of py) {
    f.lines.forEach((line, i) => {
      const m = deco.exec(line);
      if (m) {
        const v = m[1];
        const prefix = (mountPrefix.get(`${f.rel}|${v}`) ?? "") + (ownPrefix.get(`${f.rel}|${v}`) ?? "");
        let method = m[2].toUpperCase();
        if (method === "ROUTE" || method === "API_ROUTE") {
          const ms = /methods\s*=\s*\[([^\]]*)\]/.exec(m[6]);
          method = ms ? ms[1].replace(/["'\s]/g, "").toUpperCase().split(",").join("|") : "GET";
        }
        const handler = nextHandler(f, i, /^\s*(?:async\s+)?def\s+(\w+)/);
        if (m[5]) {
          out.push(ep(f, i, service, { kind: "http", method, handler, unsure: `Path comes from the variable ${m[5]}.` }));
          unknowns.push({ service, what: "route path", why: `The path is the variable ${m[5]}, not a literal.`, file: f.rel, line: i + 1 });
        } else out.push(ep(f, i, service, { kind: "http", method, path: joinPath(prefix, m[4]), handler }));
        return;
      }
      if (/\.receive_message\(/.test(line)) {
        const block = f.lines.slice(i, i + 4).join(" ");
        const q = /QueueUrl\s*=\s*([^,)]+)/.exec(block)?.[1] ?? "";
        const vars = envRefs(q).concat(envRefs(traceIdent(f, q.trim())));
        const lit = nameFromLiteral(q);
        const e = ep(f, i, service, { kind: "sqs", queue: lit ?? (vars[0] ? nameFromEnvVar(vars[0]) ?? vars[0] : undefined), handler: enclosingDef(f, i) });
        if (!lit) e.unsure = vars[0] ? `Queue comes from env var ${vars[0]}.` : "Queue URL could not be traced.";
        out.push(e);
        return;
      }
      const kc = /KafkaConsumer\(\s*["']([^"']+)["']|\.subscribe\(\s*\[\s*["']([^"']+)["']/.exec(line);
      if (kc) { out.push(ep(f, i, service, { kind: "kafka", topic: kc[1] ?? kc[2], handler: enclosingDef(f, i) })); return; }
      const sj = /@\w+\.scheduled_job\(\s*["'](\w+)["'](.*)\)|\.add_job\(\s*(\w+)\s*,\s*["'](\w+)["'](.*)\)|@repeat_every\((.*)\)|schedule\.every\((.*)$/.exec(line);
      if (sj) {
        const s = sj[1] ? `${sj[1]}${sj[2]}` : sj[4] ? `${sj[4]}${sj[5]}` : sj[6] ?? `every(${sj[7]}`;
        out.push(ep(f, i, service, { kind: "schedule", schedule: s.replace(/^\s*,\s*/, " ").trim(), handler: sj[3] ?? nextHandler(f, i, /^\s*(?:async\s+)?def\s+(\w+)/) }));
      }
    });
  }
  return out;
}

/** Follows NAME = <expr> once inside the same file. */
export function traceIdent(f: RepoFile, ident: string): string {
  if (!/^[A-Za-z_]\w*$/.test(ident)) return "";
  const re = new RegExp(`^\\s*(?:(?:const|let|var|final|static|private|String)\\s+)*${ident}\\s*(?::\\s*\\w+\\s*)?=\\s*(.+)$`);
  for (const l of f.lines) {
    const m = re.exec(l);
    if (m) return m[1];
  }
  return "";
}

function enclosingDef(f: RepoFile, i: number): string | undefined {
  for (let j = i; j >= 0; j--) {
    const m = /^\s*(?:async\s+)?def\s+(\w+)/.exec(f.lines[j]);
    if (m) return m[1];
  }
  return undefined;
}

/** `items.router` / `items_router` -> "file|var" of the router definition. */
function resolvePyRef(f: RepoFile, ref: string, byRel: Map<string, RepoFile>, dir: string): string | undefined {
  const [head, attr] = ref.includes(".") ? [ref.slice(0, ref.lastIndexOf(".")), ref.slice(ref.lastIndexOf(".") + 1)] : [ref, undefined];
  const toFile = (mod: string): string | undefined => {
    let base: string;
    if (mod.startsWith(".")) {
      const dots = /^\.+/.exec(mod)![0].length;
      let d = dirOf(f.rel);
      for (let k = 1; k < dots; k++) d = dirOf(d);
      base = joinRel(d, mod.slice(dots).replace(/\./g, "/"));
    } else base = joinRel(dir, mod.replace(/\./g, "/"));
    return [`${base}.py`, `${base}/__init__.py`].find((c) => byRel.has(c));
  };
  if (byRel.get(f.rel)!.lines.some((l) => new RegExp(`^${head}\\s*=\\s*(APIRouter|Blueprint)\\(`).test(l)) && !attr) return `${f.rel}|${head}`;
  for (const l of f.lines) {
    // from pkg.mod import router as items_router  /  from pkg import mod
    const m = /^\s*from\s+([\w.]+)\s+import\s+(.+)$/.exec(l);
    if (!m) continue;
    for (const part of m[2].replace(/[()]/g, "").split(",").map((s) => s.trim())) {
      const [name, alias] = part.split(/\s+as\s+/);
      if ((alias ?? name) !== head) continue;
      if (attr) { const file = toFile(`${m[1]}${m[1].endsWith(".") ? "" : "."}${name}`); if (file) return `${file}|${attr}`; }
      const file = toFile(m[1]);
      if (file) return `${file}|${name}`;
      const sub = toFile(`${m[1]}${m[1].endsWith(".") ? "" : "."}${name}`);
      if (sub) return `${sub}|${attr ?? "router"}`;
    }
  }
  return undefined;
}
