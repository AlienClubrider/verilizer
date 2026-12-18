// RepoReader over a folder on disk (a worktree), for the pure Java toolchain rules.
import fs from 'node:fs';
import path from 'node:path';
import type { RepoReader } from '../domain/java-toolchain.js';

const SKIP = new Set(['.git', 'target', 'build', 'out', 'node_modules', '.gradle', '.idea', '.venv', 'venv']);
const MAX_BYTES = 512 * 1024;
const MAX_FILES = 5000;

export function folderReader(root: string): RepoReader {
  const abs = (rel: string) => path.join(root, rel === '.' ? '' : rel);
  return {
    read(rel) {
      try {
        const st = fs.statSync(abs(rel));
        if (!st.isFile()) return null;
        return st.size > MAX_BYTES ? '' : fs.readFileSync(abs(rel), 'utf8');
      } catch { return null; }
    },
    files(dirRel) {
      const out: string[] = [];
      const walk = (rel: string) => {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(abs(rel), { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (out.length >= MAX_FILES) return;
          const child = rel === '.' ? e.name : `${rel}/${e.name}`;
          if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(child); } else if (e.isFile()) out.push(child);
        }
      };
      walk(dirRel);
      return out;
    },
  };
}
