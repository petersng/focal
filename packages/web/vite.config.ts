import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: { conditions: ["source"] },
  build: { outDir: "dist", emptyOutDir: true },
  // `pnpm dev` here plus the server on :10000 (FOCAL_BASE_URL=http://localhost:5173) for local work.
  server: { proxy: { "/api": "http://localhost:10000", "/auth": "http://localhost:10000" } },
  test: { environment: "jsdom", include: ["test/**/*.test.{ts,tsx}"], setupFiles: ["test/setup.ts"] },
});
