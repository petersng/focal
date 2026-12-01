import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp } from "../src/app.js";
import { createSealer } from "../src/crypto.js";
import { createDb, migrate } from "../src/db.js";
import { startWorker } from "../src/worker.js";
import { testConfig } from "../test/app.js";
import { FakeGitHub } from "../test/fake-github.js";

const BASE = "http://localhost:4319";
const DIFF = `diff --git a/src/pay.ts b/src/pay.ts
--- a/src/pay.ts
+++ b/src/pay.ts
@@ -1,3 +1,4 @@
 export function pay(amount: number) {
+  if (amount > 1000) return refund(amount);
   return amount;
 }
`;

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is required for E2E");
const db = createDb(url);
await migrate(db);
await db.query("truncate users, sessions, classifications, feedback restart identity cascade");

const gh = new FakeGitHub();
gh.addUser("alice");
gh.installations = [{ id: 1, account: "acme" }];
const repo = gh.addRepo("acme/app", { installationId: 1, readers: ["alice"] });
gh.addPull("acme/app", { number: 1, title: "Refund large payouts", headSha: "abcdef1", baseSha: "b1" }, DIFF);
repo.files["b1:.focal.yml"] = 'version: 1\ntiers:\n  1:\n    paths: ["src/pay.ts"]\nllm:\n  mode: off\n';
repo.files["abcdef1:src/pay.ts"] =
  "export function pay(amount: number) {\n  if (amount > 1000) return refund(amount);\n  return amount;\n}\n";

const config = testConfig({ baseUrl: BASE, allowedOrgs: ["acme"] });
const app = createApp({
  config,
  db,
  github: gh,
  sealer: createSealer(config.secretKey),
  webRoot: fileURLToPath(new URL("../../web/dist/", import.meta.url)),
});
startWorker({ db, github: gh, config, createLlm: () => null, pollMs: 200 });
serve({ fetch: app.fetch, port: 4319 });
