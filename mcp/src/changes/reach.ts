// Which entry points reach a branch's changed code: changed lines -> the functions they sit in -> their callers
// (found by name, as text) -> the handlers analyze_repo found. Local and static: no build, no network.
import type { RepoFiles, RepoFile } from "../analysis/files.js";
import { baseName, isInside } from "../analysis/files.js";
import type { Analysis, EntryPoint } from "../analysis/types.js";
import type { FileDiff } from "./diff.js";
import { enclosing, functionSpans, languageOf, type CodeLanguage, type Span } from "./functions.js";

export interface CodeRef { function: string; file: string; line: number }

export interface ChangedFunction extends CodeRef {
  kind: "function" | "class" | "top-level";
  service?: string;
  /** Changed lines inside it (branch's line numbers). */
  changedLines: number[];
  /** Name callers are searched by. */
  symbol?: string;
}

export interface ChangedFile {
  file: string;
  status: FileDiff["status"];
  service?: string;
  language?: CodeLanguage;
  test: boolean;
  changedLines: number[];
  functions: string[];
}

export interface ReachedEntryPoint extends EntryPoint {
  /** Changed functions this entry point reaches. */
  reaches: CodeRef[];
  /** Shortest call chain found, from the handler down to changed code. */
  via: CodeRef[];
  /** "direct": the handler itself changed. "calls": it reaches changed code through the calls in `via`. */
  how: "direct" | "calls";
}

export interface ReachResult {
  changedFunctions: ChangedFunction[];
  entrypoints: ReachedEntryPoint[];
  /** Changed functions no entry point was found to reach, with where they are referenced from. */
  unreached: Array<CodeRef & { referencedFrom: Array<CodeRef & { text: string; test: boolean }> }>;
  /** Tests already in the repo that mention changed functions: good templates for set-up code. */
  existingTests: Array<{ file: string; line: number; text: string; mentions: string }>;
  notes: string[];
}

const TEST_FILE = /(^|\/)(test_[^/]*\.py|[^/]*_test\.py|conftest\.py|[^/]*(Test|Tests|IT)\.(java|kt)|[^/]*\.(test|spec)\.[cm]?[jt]sx?|[^/]*_test\.go)$/;
export const isTestFile = (rel: string) => TEST_FILE.test(rel) || /(^|\/)(tests?|__tests__|src\/test)\//.test(rel);

const GENERIC = new Set(["get", "set", "run", "call", "apply", "handle", "init", "__init__", "main", "create", "update", "delete", "save", "send", "list", "find", "load", "process", "execute", "start", "stop", "close", "open", "read", "write", "build", "toString", "equals", "hashCode", "map", "filter", "value", "name", "id"]);
const MAX_DEPTH = 8;
const MAX_NODES = 300;
const MAX_HITS_PER_SYMBOL = 60;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const clipText = (t: string) => (t.trim().length > 160 ? t.trim().slice(0, 157) + "..." : t.trim());
const isComment = (l: string) => /^\s*(#|\/\/|\*|\/\*)/.test(l);

interface Node {
  key: string;
  file: string;
  span?: Span;
  line: number;
  label: string;
  symbol?: string;
  depth: number;
}

/** Name a top-level changed line assigns (a constant, a module variable), if any. */
function assignedName(line: string): string | undefined {
  const m = /^\s*(?:export\s+)?(?:(?:public|private|protected|static|final|const|let|var|val)\s+)*(?:[\w<>[\],.?]+\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=(?!=)/.exec(line);
  return m && !["if", "return"].includes(m[1]) ? m[1] : undefined;
}

function symbolPattern(symbol: string, kind: "call" | "name"): RegExp {
  const s = esc(symbol);
  if (kind === "name") return new RegExp(`(?<![\\w$])${s}(?![\\w$])`);
  // a call, a method reference, or the function passed as an argument (router.post("/x", handler))
  return new RegExp(`(?<![\\w$])${s}\\s*\\(|::${s}\\b|[,(]\\s*${s}\\s*[,)]`);
}

export function reach(repo: RepoFiles, analysis: Analysis, diffs: FileDiff[]): ReachResult {
  const notes: string[] = [];
  const serviceOf = (rel: string) => analysis.services.filter((s) => isInside(rel, s.path)).sort((a, b) => b.path.length - a.path.length)[0]?.name;
  const spanCache = new Map<string, Span[]>();
  const spansOf = (f: RepoFile): Span[] => {
    let s = spanCache.get(f.rel);
    if (!s) { const lang = languageOf(f.rel); s = lang ? functionSpans(f.lines, lang) : []; spanCache.set(f.rel, s); }
    return s;
  };

  // 1. changed lines -> changed functions (roots)
  const roots: Node[] = [];
  const changedFunctions: ChangedFunction[] = [];
  const byKey = new Map<string, Node>();
  for (const d of diffs) {
    if (d.status === "deleted" || isTestFile(d.file) || !languageOf(d.file)) continue;
    const f = repo.byRel.get(d.file);
    if (!f) continue;
    const lines = [...new Set([...d.changed, ...d.removedAt])].filter((n) => n >= 1 && n <= f.lines.length).sort((a, b) => a - b);
    const groups = new Map<string, { span?: Span; lines: number[]; symbol?: string }>();
    for (const n of lines) {
      const span = enclosing(spansOf(f), n);
      const symbol = span ? undefined : assignedName(f.lines[n - 1]);
      if (!span && !symbol) continue; // imports, blank lines, comments
      const key = span ? `${f.rel}:${span.line}` : `${f.rel}:${n}`;
      const g = groups.get(key) ?? { span, lines: [], symbol };
      g.lines.push(n);
      groups.set(key, g);
    }
    for (const [key, g] of groups) {
      // an inline handler (router.post("/x", (req, res) => {...})) has no name to search by; its entry point is on its line
      const sym = g.span ? (g.span.name === "__init__" ? g.span.qualified.split(".")[0] : g.span.name) : g.symbol!;
      const label = g.span ? g.span.qualified : sym;
      const node: Node = { key, file: f.rel, span: g.span, line: g.span?.line ?? g.lines[0], label, symbol: g.span?.name.startsWith("anonymous@") ? undefined : sym, depth: 0 };
      roots.push(node);
      byKey.set(key, node);
      changedFunctions.push({
        function: label, file: f.rel, line: node.line, kind: g.span ? g.span.kind : "top-level",
        service: serviceOf(f.rel), changedLines: g.lines, ...(node.symbol ? { symbol: node.symbol } : {}),
      });
      if (node.symbol && GENERIC.has(node.symbol)) notes.push(`${label} has a common name (${node.symbol}); callers found by that name may include unrelated code.`);
    }
  }

  // 2. callers by name, breadth first, within the same service's code of the same language.
  //    Edges go caller -> callee, so an entry point's handler can be walked down to every changed function it reaches.
  const callees = new Map<string, Set<string>>();
  const link = (from: string, to: string) => { if (!callees.has(from)) callees.set(from, new Set()); callees.get(from)!.add(to); };
  const sites = new Map<string, Set<string>>(); // "file:line" of a reference -> keys of the nodes it references
  const testRefs: ReachResult["existingTests"] = [];
  const refsFrom = new Map<string, Array<CodeRef & { text: string; test: boolean }>>();
  const moduleNames = new Set(repo.files.filter((f) => languageOf(f.rel)).map((f) => baseName(f.rel).replace(/\.[^.]+$/, "")));
  const queue = [...roots];
  while (queue.length && byKey.size < MAX_NODES) {
    const node = queue.shift()!;
    if (!node.symbol || node.depth >= MAX_DEPTH) continue;
    const lang = languageOf(node.file);
    const svc = serviceOf(node.file);
    const ownModule = baseName(node.file).replace(/\.[^.]+$/, "");
    const pat = symbolPattern(node.symbol, node.span ? "call" : "name");
    const viaOtherModule = new RegExp(`(?<![\\w$])([A-Za-z_$][\\w$]*)\\.${esc(node.symbol)}\\b`);
    let hits = 0;
    for (const f of repo.files) {
      if (languageOf(f.rel) !== lang || (svc && serviceOf(f.rel) !== svc && !isTestFile(f.rel))) continue;
      const test = isTestFile(f.rel);
      for (let i = 0; i < f.lines.length && hits < MAX_HITS_PER_SYMBOL; i++) {
        const l = f.lines[i];
        if (isComment(l) || !pat.test(l)) continue;
        if (f.rel === node.file && node.span && i + 1 >= node.span.from && i + 1 <= node.span.end) continue; // itself / recursion
        if (f.rel === node.file && !node.span && i + 1 === node.line) continue;
        if (new RegExp(`(def|function|class)\\s+${esc(node.symbol)}\\b`).test(l)) continue;
        if (/^\s*(from|import)\s/.test(l)) continue;
        // `db.reserve(...)` is another module's reserve when db is a module of this repo other than the one defining it
        const qual = viaOtherModule.exec(l)?.[1];
        if (qual && qual !== ownModule && moduleNames.has(qual) && !l.replace(viaOtherModule, "").match(pat)) continue;
        hits++;
        const span = enclosing(spansOf(f), i + 1);
        const ref = { function: span?.qualified ?? "(top level)", file: f.rel, line: i + 1, text: clipText(l), test };
        const refs = refsFrom.get(node.key) ?? [];
        if (refs.length < 8) refs.push(ref);
        refsFrom.set(node.key, refs);
        if (test) {
          if (testRefs.length < 15 && node.depth === 0) testRefs.push({ file: f.rel, line: i + 1, text: clipText(l), mentions: node.label });
          continue;
        }
        const siteKey = `${f.rel}:${i + 1}`;
        sites.set(siteKey, (sites.get(siteKey) ?? new Set()).add(node.key));
        if (!span) continue;
        const key = `${f.rel}:${span.line}`;
        link(key, node.key);
        if (byKey.has(key)) continue;
        const sym = span.name.startsWith("anonymous@") ? undefined : span.name === "__init__" ? span.qualified.split(".")[0] : span.name;
        const next: Node = { key, file: f.rel, span, line: span.line, label: span.qualified, symbol: sym, depth: node.depth + 1 };
        byKey.set(key, next);
        queue.push(next);
      }
    }
  }
  if (byKey.size >= MAX_NODES) notes.push(`Stopped after ${MAX_NODES} functions; the call graph is large, so some entry points may be missing.`);

  // 3. entry points: walk down from the handler (and anything referenced on the entry point's own line) to changed functions
  const rootKeys = new Set(roots.map((r) => r.key));
  const walkDown = (starts: string[]) => {
    const prev = new Map<string, string | null>(starts.map((s) => [s, null]));
    const order = [...starts];
    for (let i = 0; i < order.length; i++) for (const c of callees.get(order[i]) ?? []) if (!prev.has(c)) { prev.set(c, order[i]); order.push(c); }
    const found = order.filter((k) => rootKeys.has(k));
    const path = (k: string) => { const out: string[] = []; for (let c: string | null | undefined = k; c; c = prev.get(c)) out.unshift(c); return out; };
    return { found, path };
  };
  const ref = (k: string): CodeRef => { const n = byKey.get(k)!; return { function: n.label, file: n.file, line: n.line }; };
  const entrypoints: ReachedEntryPoint[] = [];
  const reachedRoots = new Set<string>();
  for (const ep of analysis.entrypoints) {
    const f = repo.byRel.get(ep.file);
    if (!f) continue;
    const spans = spansOf(f).filter((s) => s.kind === "function");
    const handler = (ep.handler && (spans.filter((s) => s.name === ep.handler && s.line >= ep.line - 1).sort((a, b) => a.line - b.line)[0]
      ?? spans.find((s) => s.name === ep.handler)))
      || spans.find((s) => s.from >= ep.line && s.from <= ep.line + 8 && s.line <= ep.line + 8)
      || enclosing(spans, ep.line);
    const starts: string[] = [];
    if (handler && byKey.has(`${f.rel}:${handler.line}`)) starts.push(`${f.rel}:${handler.line}`);
    for (const k of sites.get(`${f.rel}:${ep.line}`) ?? []) starts.push(k);
    if (!starts.length && ep.handler && !handler) {
      // handler defined in another file of the service (imported)
      for (const n of byKey.values()) if (n.span?.name === ep.handler && serviceOf(n.file) === ep.service) starts.push(n.key);
    }
    const { found, path } = walkDown(starts);
    if (!found.length) continue;
    found.forEach((k) => reachedRoots.add(k));
    const via = path(found[0]);
    entrypoints.push({
      ...ep,
      reaches: found.map(ref),
      via: via.map(ref),
      how: via.length === 1 ? "direct" : "calls",
    });
  }

  const unreached = roots.filter((r) => !reachedRoots.has(r.key)).map((r) => ({ function: r.label, file: r.file, line: r.line, referencedFrom: refsFrom.get(r.key) ?? [] }));
  if (roots.some((r) => !r.symbol)) notes.push("Changed inline handlers (anonymous functions) are matched only to an entry point on the same line.");
  return { changedFunctions, entrypoints, unreached, existingTests: testRefs, notes };
}

/** Changed files with their changed lines and the functions those lines sit in. */
export function describeFiles(repo: RepoFiles, analysis: Analysis, diffs: FileDiff[]): ChangedFile[] {
  const serviceOf = (rel: string) => analysis.services.filter((s) => isInside(rel, s.path)).sort((a, b) => b.path.length - a.path.length)[0]?.name;
  return diffs.map((d) => {
    const lang = languageOf(d.file) ?? undefined;
    const f = repo.byRel.get(d.file);
    const spans = f && lang ? functionSpans(f.lines, lang) : [];
    const fns = new Set<string>();
    for (const n of d.changed) { const s = enclosing(spans, n); if (s) fns.add(`${s.qualified}:${s.line}`); }
    return {
      file: d.file, status: d.status, ...(serviceOf(d.file) ? { service: serviceOf(d.file) } : {}), ...(lang ? { language: lang } : {}),
      test: isTestFile(d.file), changedLines: d.changed.slice(0, 200), functions: [...fns],
    };
  });
}
