import { envRefs, resolvePlaceholder, type ConfigEntry } from "./config.js";
import { finding, isCommentLine, type RepoFile } from "./files.js";
import { traceIdent } from "./entrypoints.js";
import type { OutboundCall, Unknown } from "./types.js";

interface Rule { client: string; re: RegExp; methodGroup?: number; argGroup: number; ext: RegExp }

const RULES: Rule[] = [
  { client: "fetch", re: /\bfetch\(\s*([^,)]+)/, argGroup: 1, ext: /\.[mc]?[jt]s$/ },
  { client: "axios", re: /\baxios\.(get|post|put|patch|delete|request)\(\s*([^,)]+)/, methodGroup: 1, argGroup: 2, ext: /\.[mc]?[jt]s$/ },
  { client: "axios", re: /\baxios\.create\(\s*\{[^}]*baseURL\s*:\s*([^,}]+)/, argGroup: 1, ext: /\.[mc]?[jt]s$/ },
  { client: "got", re: /\bgot(?:\.(get|post|put|patch|delete))?\(\s*([^,)]+)/, methodGroup: 1, argGroup: 2, ext: /\.[mc]?[jt]s$/ },
  { client: "requests", re: /\brequests\.(get|post|put|patch|delete|request)\(\s*([^,)]+)/, methodGroup: 1, argGroup: 2, ext: /\.py$/ },
  { client: "httpx", re: /\bhttpx\.(get|post|put|patch|delete|request)\(\s*([^,)]+)/, methodGroup: 1, argGroup: 2, ext: /\.py$/ },
  { client: "httpx", re: /\bhttpx\.(?:Async)?Client\([^)]*base_url\s*=\s*([^,)]+)/, argGroup: 1, ext: /\.py$/ },
  // client/session objects: only counted in files that import httpx or requests (see needs)
  { client: "http-client", re: /\b(?:client|session|http)\.(get|post|put|patch|delete)\(\s*([^,)]+)/, methodGroup: 1, argGroup: 2, ext: /\.py$/ },
  { client: "RestTemplate", re: /\b\w*[rR]estTemplate\.(getForObject|getForEntity|postForObject|postForEntity|exchange|put|delete|patchForObject)\(\s*([^,)]+)/, methodGroup: 1, argGroup: 2, ext: /\.(java|kt)$/ },
  { client: "WebClient", re: /WebClient\.(?:builder\(\)\.baseUrl|create)\(\s*([^,)]+)/, argGroup: 1, ext: /\.(java|kt)$/ },
  { client: "RestClient", re: /RestClient\.(?:builder\(\)\.baseUrl|create)\(\s*([^,)]+)/, argGroup: 1, ext: /\.(java|kt)$/ },
  { client: "Feign", re: /@FeignClient\((.*)\)/, argGroup: 1, ext: /\.(java|kt)$/ },
  { client: "HttpClient", re: /URI\.create\(\s*([^)]+)\)/, argGroup: 1, ext: /\.(java|kt)$/ },
];

export function scanOutbound(service: string, files: RepoFile[], config: Map<string, ConfigEntry>, serviceNames: string[], unknowns: Unknown[]): OutboundCall[] {
  const out: OutboundCall[] = [];
  for (const f of files) {
    const usesHttpLib = f.lines.some((l) => /^\s*(import|from)\s+(httpx|requests|aiohttp)\b/.test(l));
    const rules = RULES.filter((r) => r.ext.test(f.rel) && (r.client !== "http-client" || usesHttpLib));
    if (!rules.length || /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.|test_[^/]*\.py$/.test(f.rel)) continue;
    // Spring: @Value("${payments.url}") String paymentsUrl  ->  field name -> placeholder
    const valueFields = new Map<string, string>();
    f.lines.forEach((l, i) => {
      const m = /@Value\(\s*"([^"]+)"\s*\)\s*(?:private\s+|final\s+)*\w+\s+(\w+)/.exec(l + " " + (f.lines[i + 1] ?? ""));
      if (m) valueFields.set(m[2], m[1]);
    });
    f.lines.forEach((line, i) => {
      if (isCommentLine(line)) return;
      for (const r of rules) {
        const m = r.re.exec(line);
        if (!m) continue;
        const arg = m[r.argGroup].trim();
        if (r.client === "fetch" && /^['"`]\//.test(arg)) continue; // relative fetch: same origin
        const call: OutboundCall = { ...finding(f, i), service, client: r.client };
        const method = r.methodGroup ? m[r.methodGroup] : undefined;
        if (method) call.method = method.replace(/(For\w+|exchange|request)$/, "").toUpperCase() || undefined;
        if (r.client === "fetch") call.method = /method\s*:\s*['"](\w+)['"]/.exec(f.lines.slice(i, i + 4).join(" "))?.[1]?.toUpperCase() ?? "GET";
        traceTarget(call, arg, f, config, valueFields);
        const hay = `${call.target ?? ""} ${call.envVar ?? ""} ${call.configKey ?? ""}`.toLowerCase().replace(/[_.]/g, "-");
        const to = serviceNames.find((s) => s !== service && new RegExp(`(^|[^a-z0-9])${s.toLowerCase()}([^a-z0-9]|$)`).test(hay));
        if (to) call.toService = to;
        if (!call.target && !call.envVar && !call.configKey) {
          unknowns.push({ service, what: "outbound target", why: `The URL comes from \`${arg.slice(0, 60)}\`, which could not be traced to an env var, config key or literal.`, file: f.rel, line: i + 1 });
        }
        out.push(call);
        break;
      }
    });
  }
  return out;
}

function traceTarget(call: OutboundCall, arg: string, f: RepoFile, config: Map<string, ConfigEntry>, valueFields: Map<string, string>) {
  const tryExpr = (expr: string, depth: number): boolean => {
    const lit = /['"`](https?:\/\/[^'"`$]+|https?:\/\/[^'"`]*)['"`]/.exec(expr)?.[1];
    const env = envRefs(expr)[0];
    const feign = /url\s*=\s*"([^"]+)"/.exec(expr)?.[1];
    const ph = feign ?? /"(\$\{[^}]+\})/.exec(expr)?.[1];
    if (ph) {
      const r = resolvePlaceholder(ph, config);
      if (r.configKey) call.configKey = r.configKey;
      if (r.envVar) call.envVar = r.envVar;
      if (r.value) call.target = r.value;
      if (!call.target) call.target = r.envVar ? `$${r.envVar}` : ph;
      return true;
    }
    if (env) { call.envVar = env; call.target = expr.match(/https?:\/\/[^'"`\s,)]+/)?.[0] ?? `$${env}`; return true; }
    if (lit) { call.target = lit; return true; }
    if (depth > 1) return false;
    // follow identifiers: f"{BASE}/x", BASE + "/x", `${base}/x`, this.paymentsUrl + "/x"
    for (const id of new Set([...expr.matchAll(/(?:\{|\$\{|^|\+\s*|this\.)([A-Za-z_]\w*)/g)].map((x) => x[1]))) {
      if (/^(f|self|this|new|await|String|URI)$/.test(id)) continue;
      const vf = valueFields.get(id);
      if (vf && tryExpr(`"${vf}"`, depth + 1)) return true;
      const t = traceIdent(f, id);
      if (t && tryExpr(t, depth + 1)) return true;
      const self = traceIdent(f, `self.${id}`);
      if (self && tryExpr(self, depth + 1)) return true;
    }
    return false;
  };
  tryExpr(arg.replace(/^f(['"])/, "$1"), 0);
}
