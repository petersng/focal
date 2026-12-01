import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: { include: ["test/**/*.test.ts"], setupFiles: ["../../test/fast-check-setup.ts"], testTimeout: 15_000 },
});
