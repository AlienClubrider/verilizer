// Build: copy public/ into dist/, with every asset under a folder named after a hash of its contents
// (dist/a-<hash>/...), so a browser or Cloudflare never mixes cached old JS/CSS with a new index.html.
// ES module imports stay relative, so they land in the same versioned folder.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const pub = join(root, "public");
const dist = join(root, "dist");

const files = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? files(p) : [p];
}).sort();

const hash = createHash("sha256");
for (const f of files(pub)) hash.update(relative(pub, f)).update(readFileSync(f));
const version = `a-${hash.digest("hex").slice(0, 10)}`;

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, version), { recursive: true });
for (const n of readdirSync(pub)) if (n !== "index.html") cpSync(join(pub, n), join(dist, version, n), { recursive: true });

const html = readFileSync(join(pub, "index.html"), "utf8")
  .replace(/(<link[^>]+href=")(?!https?:|\/|#)([^"]+")/g, `$1${version}/$2`)
  .replace(/(<script[^>]+src=")(?!https?:|\/)([^"]+")/g, `$1${version}/$2`);
writeFileSync(join(dist, "index.html"), html);
console.log(`web/dist built (${version})`);
