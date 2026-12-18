import { cpSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Fixture repos live in mcp/test/fixtures (tests run from dist/test). */
export const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "../../test/fixtures");

const copies: string[] = [];
// node:test runs each test file in its own process, so removing the copies on exit cleans up after every file.
process.on("exit", () => { for (const d of copies) rmSync(d, { recursive: true, force: true }); });

/** A throwaway copy of a fixture repo, so tests can write into it; removed when the test process exits. */
export function copyFixture(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `verilizer-mcp-${name}-`));
  copies.push(dir);
  cpSync(join(FIXTURES, name), dir, { recursive: true });
  return dir;
}

export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const f = join(d, n);
      if (statSync(f).isDirectory()) walk(f); else out.push(relative(root, f));
    }
  };
  walk(root);
  return out.sort();
}
