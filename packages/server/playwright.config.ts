import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.spec.ts",
  timeout: 30_000,
  use: { baseURL: "http://localhost:4319", ...devices["Desktop Chrome"] },
  webServer: {
    command: "node --import tsx/esm e2e/serve.ts",
    url: "http://localhost:4319/healthz",
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
