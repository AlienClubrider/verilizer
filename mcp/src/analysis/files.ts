import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Finding } from "./types.js";

const SKIP_DIRS = new Set([
  ".git", "node_modules", "target", "build", "dist", "out", ".gradle", ".idea", ".vscode", "venv", ".venv", "env",
  "__pycache__", ".mypy_cache", ".pytest_cache", ".tox", ".next", "coverage", ".verilizer", ".verify", "vendor", ".terraform",
]);
const TEXT_EXT = /\.(java|kt|kts|groovy|js|mjs|cjs|ts|mts|cts|jsx|tsx|py|go|properties|ya?ml|json|toml|cfg|ini|xml|sql|txt|env|example|sample|conf|gradle)$/i;
const NAMED_FILES = /^(Dockerfile.*|.*\.Dockerfile|Procfile|Makefile|\.env.*|requirements.*\.txt|Pipfile|go\.mod|mvnw|gradlew|\.java-version|\.tool-versions|\.sdkmanrc)$/i;
const MAX_FILE_BYTES = 512 * 1024;

export interface RepoFile {
  /** repo-relative, forward slashes */
  rel: string;
  lines: string[];
}

export interface RepoFiles {
  files: RepoFile[];
  truncated: boolean;
  byRel: Map<string, RepoFile>;
}

/** Reads every text file worth scanning, skipping build output and dependency folders. */
export function readRepo(root: string, maxFiles = 5000): RepoFiles {
  const files: RepoFile[] = [];
  let truncated = false;
  const walk = (dir: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (files.length >= maxFiles) { truncated = true; return; }
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full);
      } else if (e.isFile() && (TEXT_EXT.test(e.name) || NAMED_FILES.test(e.name))) {
        try {
          if (statSync(full).size > MAX_FILE_BYTES) continue;
          const rel = relative(root, full).split(sep).join("/");
          files.push({ rel, lines: readFileSync(full, "utf8").split(/\r?\n/) });
        } catch { /* unreadable: skip */ }
      }
    }
  };
  walk(root);
  return { files, truncated, byRel: new Map(files.map((f) => [f.rel, f])) };
}

export function finding(file: RepoFile, index: number): Finding {
  const t = file.lines[index]?.trim() ?? "";
  return { file: file.rel, line: index + 1, text: t.length > 160 ? t.slice(0, 157) + "..." : t };
}

export function dirOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "." : rel.slice(0, i);
}

export function baseName(rel: string): string {
  return rel.slice(rel.lastIndexOf("/") + 1);
}

/** True when `rel` sits inside folder `dir` ("." is the root). */
export function isInside(rel: string, dir: string): boolean {
  return dir === "." || rel === dir || rel.startsWith(dir + "/");
}

export function joinRel(dir: string, name: string): string {
  return dir === "." ? name : `${dir}/${name}`;
}

/** Strips // and # line comments well enough to avoid matching commented-out code. */
export function isCommentLine(line: string): boolean {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("#") || t.startsWith("*") || t.startsWith("/*");
}
