// The real Verilizer server (server/dist) with its own home and a fresh copy of examples/shop, for test:real.
// Needs Docker. On the homelab box run with VERILIZER_APPARMOR_SHIM=1.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const { settingsFromEnv, startServer } = await import(join(root, "server/dist/src/main.js"));

const tmp = mkdtempSync(join(tmpdir(), "verilizer-real-"));
const shop = join(tmp, "shop-real"); // its own env ids, apart from any other Verilizer on this machine
execFileSync(join(root, "examples/make-shop-repo.sh"), [shop], { stdio: "inherit" });

const s = { ...settingsFromEnv(), home: join(tmp, "home"), webDir: join(root, "web/dist") };
const { stop, verilizer } = await startServer(s);
await verilizer.addRepo(shop);
console.log(`real Verilizer on http://${s.host}:${s.port} with ${shop}`);

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    await stop();
    rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
  });
}
