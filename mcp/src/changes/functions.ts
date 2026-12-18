// Finds functions, methods and classes in a source file by text (no parser), with the lines each one spans.
// Good enough to say which function a changed line sits in and which function a call sits in.

export type CodeLanguage = "python" | "java" | "node" | "go";

export interface Span {
  /** Short name (`reserve`), or `anonymous@12` for an unnamed function. */
  name: string;
  /** `Class.method` when inside a class, else the short name. */
  qualified: string;
  kind: "function" | "class";
  /** 1-based line of the `def` / signature. */
  line: number;
  /** First decorator or annotation line above it (= line when none). */
  from: number;
  /** Last line of its body. */
  end: number;
}

export function languageOf(file: string): CodeLanguage | null {
  if (/\.py$/.test(file)) return "python";
  if (/\.(java|kt)$/.test(file)) return "java";
  if (/\.([cm]?js|jsx|[cm]?ts|tsx)$/.test(file) && !/\.d\.ts$/.test(file)) return "node";
  if (/\.go$/.test(file)) return "go";
  return null;
}

export function functionSpans(lines: string[], lang: CodeLanguage): Span[] {
  const spans = lang === "python" ? pythonSpans(lines) : curlySpans(lines, lang);
  // qualify by the innermost class around each function
  const classes = spans.filter((s) => s.kind === "class");
  for (const s of spans) {
    if (s.kind !== "function") continue;
    const owner = classes.filter((c) => c.line < s.line && c.end >= s.end).sort((a, b) => b.line - a.line)[0];
    if (owner) s.qualified = `${owner.name}.${s.name}`;
  }
  return spans.sort((a, b) => a.line - b.line);
}

/** The innermost function (else class) whose lines include `line`. */
export function enclosing(spans: Span[], line: number): Span | undefined {
  const hits = spans.filter((s) => s.from <= line && line <= s.end);
  return hits.filter((s) => s.kind === "function").sort((a, b) => b.line - a.line)[0] ?? hits.sort((a, b) => b.line - a.line)[0];
}

const indentOf = (l: string) => /^\s*/.exec(l)![0].replace(/\t/g, "    ").length;
const blankOrComment = (l: string) => !l.trim() || l.trim().startsWith("#");

function pythonSpans(lines: string[]): Span[] {
  const out: Span[] = [];
  lines.forEach((l, i) => {
    const m = /^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/.exec(l) ?? /^(\s*)class\s+(\w+)\b/.exec(l);
    if (!m) return;
    const kind = /^\s*class\b/.test(l) ? "class" : "function";
    const ind = indentOf(m[1]);
    // the signature may span lines: it ends where brackets close and the line ends with ':'
    let depth = 0;
    let sigEnd = i;
    for (let j = i; j < Math.min(lines.length, i + 40); j++) {
      const code = lines[j].replace(/#.*$/, "");
      for (const c of code) depth += c === "(" || c === "[" || c === "{" ? 1 : c === ")" || c === "]" || c === "}" ? -1 : 0;
      sigEnd = j;
      if (depth <= 0 && /:\s*(\S.*)?$/.test(code.trim()) && code.trim().endsWith(":")) break;
      if (depth <= 0 && /:\s*\S/.test(code) && j === i && !code.trim().endsWith(":")) break; // one-liner `def f(): return 1`
    }
    let end = sigEnd;
    for (let j = sigEnd + 1; j < lines.length; j++) {
      if (blankOrComment(lines[j])) continue;
      if (indentOf(lines[j]) <= ind) break;
      end = j;
    }
    let from = i;
    while (from > 0 && lines[from - 1].trim().startsWith("@")) from--;
    out.push({ name: m[2], qualified: m[2], kind, line: i + 1, from: from + 1, end: end + 1 });
  });
  return out;
}

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "new", "else", "throw", "try", "do", "synchronized", "function", "await", "typeof", "super", "this", "case", "with", "assert", "yield", "sizeof", "select", "go", "defer"]);

/** Code without string contents and comments, so braces in them are not counted. */
function stripCode(l: string): string {
  return l.replace(/\\./g, "").replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '""').replace(/\/\*.*?\*\//g, "").replace(/\/\/.*$/, "");
}

function curlyStart(l: string, lang: CodeLanguage): { name: string; kind: "function" | "class"; anonymous?: boolean } | null {
  const code = stripCode(l);
  if (/^\s*(\*|\/\/|\/\*)/.test(l)) return null;
  const cls = /\b(?:class|interface|enum|record|object)\s+([A-Za-z_$][\w$]*)/.exec(code);
  if (cls && lang !== "go" && !/\bnew\s+class\b/.test(code)) return { name: cls[1], kind: "class" };
  if (lang === "go") {
    const g = /^func\s+(?:\([^)]*\)\s*)?(\w+)\s*[([]/.exec(code);
    if (g) return { name: g[1], kind: "function" };
    const t = /^type\s+(\w+)\s+struct\b/.exec(code);
    return t ? { name: t[1], kind: "class" } : null;
  }
  if (lang === "java") {
    const kt = /\bfun\s+(?:<[^>]+>\s+)?(?:[\w.]+\.)?(\w+)\s*\(/.exec(code);
    if (kt) return { name: kt[1], kind: "function" };
    const m = /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|protected|private|static|final|abstract|synchronized|native|default|override|open|internal)\s+)*(?:<[^>]+>\s+)?(?:[\w$.]+(?:<.*>)?(?:\[\])*\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(code);
    if (m && !KEYWORDS.has(m[1]) && !/^\s*(return|throw|new)\b/.test(code) && !/=/.test(code.slice(0, code.indexOf("(")))) return { name: m[1], kind: "function" };
    if (/->\s*\{\s*$/.test(code)) return { name: "", kind: "function", anonymous: true };
    return null;
  }
  const pats = [
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
    /^\s*(?:(?:static|async|get|set|public|private|protected|readonly)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$/,
    /^\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>)/,
    /^\s*(?:exports|module\.exports)\.([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/,
  ];
  for (const p of pats) {
    const m = p.exec(code);
    if (m && !KEYWORDS.has(m[1])) return { name: m[1], kind: "function" };
  }
  if (/=>\s*\{\s*$|\bfunction\s*\([^)]*\)\s*\{\s*$/.test(code)) return { name: "", kind: "function", anonymous: true };
  return null;
}

function curlySpans(lines: string[], lang: CodeLanguage): Span[] {
  const out: Span[] = [];
  for (let i = 0; i < lines.length; i++) {
    const s = curlyStart(lines[i], lang);
    if (!s) continue;
    // body: from the first `{` (within a few lines, before any `;`) to its matching `}`
    let depth = 0;
    let opened = false;
    let end = -1;
    for (let j = i; j < lines.length && (opened || j < i + 12); j++) {
      const code = stripCode(lines[j]);
      for (const c of code) {
        if (!opened && c === ";") { end = -2; break; }
        if (c === "{") { depth++; opened = true; } else if (c === "}" && opened) { depth--; if (depth === 0) { end = j; break; } }
      }
      if (end !== -1) break;
    }
    if (end < 0) {
      // `const f = (x) => x + 1;` and other one-line arrows count as a one-line function
      if (lang === "node" && s.kind === "function" && !s.anonymous && /=>/.test(lines[i])) end = i;
      else continue;
    }
    let from = i;
    while (from > 0 && /^\s*@\w/.test(lines[from - 1])) from--;
    const name = s.anonymous ? `anonymous@${i + 1}` : s.name;
    out.push({ name, qualified: name, kind: s.kind, line: i + 1, from: from + 1, end: end + 1 });
  }
  return out;
}
