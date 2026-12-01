import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createSealer } from "./crypto.js";
import { createDb, migrate } from "./db.js";
import { createGitHubApi } from "./github/octokit.js";
import { logError } from "./log.js";
import { startWorker } from "./worker.js";

const WEB_ROOT = fileURLToPath(new URL("../../web/dist/", import.meta.url));

/** Loads config, migrates the database, then serves the API, web app and job worker until SIGTERM or SIGINT. */
async function main(): Promise<void> {
  const config = loadConfig(process.env);
  try {
    process.stdout.write(
      `Allowed accounts: ${config.allowedOrgs.length ? config.allowedOrgs.join(", ") : "any (FOCAL_ALLOWED_ORGS=*)"}\n`,
    );
    const db = createDb(config.databaseUrl, undefined, (err) => logError(config, err, "database pool"));
    const applied = await migrate(db);
    if (applied.length) process.stdout.write(`Applied migrations: ${applied.join(", ")}\n`);
    const github = createGitHubApi(config);
    const app = createApp({ config, db, github, sealer: createSealer(config.secretKey), webRoot: WEB_ROOT });
    const worker = startWorker({ db, github, config });
    const server = serve({ fetch: app.fetch, port: config.port }, ({ port }) =>
      process.stdout.write(`Focal listening on ${port}\n`),
    );
    server.on("error", (err) => {
      logError(config, err, "server");
      process.exit(1);
    });
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      try {
        // In parallel: the worker must requeue unfinished jobs before the platform's kill deadline,
        // even if HTTP connections are slow to drain.
        await Promise.all([
          new Promise<void>((resolve) =>
            server.close((err) => {
              if (err) logError(config, err, "server close");
              resolve();
            }),
          ),
          worker.stop(),
        ]);
        await db.end();
        process.exit(0);
      } catch (err) {
        logError(config, err, "shutdown");
        process.exit(1);
      }
    };
    process.once("SIGTERM", () => void shutdown());
    process.once("SIGINT", () => void shutdown());
  } catch (err) {
    logError(config, err, "startup");
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  // Config errors name variables only, never values.
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
