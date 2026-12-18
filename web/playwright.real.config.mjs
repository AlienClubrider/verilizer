// The screen against the REAL server (server/dist) and real Docker + floci, on a fresh copy of examples/shop.
// Run: npm run test:real (needs Docker; on the homelab box add VERILIZER_APPARMOR_SHIM=1). Build first (npm run build at the root).
import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.REAL_TEST_PORT || 8896);

export default defineConfig({
  testDir: "test/real",
  workers: 1,
  timeout: 15 * 60 * 1000,
  expect: { timeout: 20000 },
  reporter: [["list"]],
  outputDir: process.env.UI_TEST_OUT || "test-results",
  use: { baseURL: `http://127.0.0.1:${PORT}`, viewport: { width: 1440, height: 1000 } },
  webServer: {
    command: "node test/real/serve.mjs",
    env: { VERILIZER_PORT: String(PORT), VERILIZER_HOST: "127.0.0.1" },
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 60000,
    stdout: "pipe",
    gracefulShutdown: { signal: "SIGTERM", timeout: 120000 },
  },
});
