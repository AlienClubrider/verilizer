import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.UI_TEST_PORT || 8898);

export default defineConfig({
  testDir: "test/ui",
  workers: 1,
  timeout: 30000,
  reporter: [["list"]],
  outputDir: process.env.UI_TEST_OUT || "test-results",
  use: { baseURL: `http://127.0.0.1:${PORT}`, viewport: { width: 1440, height: 900 } },
  webServer: {
    command: `node dev/fake-server.mjs`,
    env: { PORT: String(PORT), FAKE_SPEED: "0.35" },
    url: `http://127.0.0.1:${PORT}/api/repos`,
    reuseExistingServer: false,
  },
});
