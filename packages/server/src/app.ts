import { Hono } from "hono";
import { deleteCookie } from "hono/cookie";
import { feedbackRoutes } from "./api/feedback.js";
import { repoRoutes } from "./api/repos.js";
import { authRoutes } from "./auth/routes.js";
import { authCookies } from "./auth/cookies.js";
import { requireUser } from "./auth/session.js";
import type { Config } from "./config.js";
import type { Sealer } from "./crypto.js";
import { isConnectionError, type Db } from "./db.js";
import { HttpError, SessionExpiredError } from "./errors.js";
import type { GitHubApi, UserGitHub } from "./github/types.js";
import { logError } from "./log.js";
import { limitBody, requireJsonPost, securityHeaders } from "./security.js";
import { serveWeb } from "./static.js";
import type { User } from "./store/users.js";

/** Everything the HTTP app needs; tests pass fakes. */
export interface AppDeps {
  config: Config;
  db: Db;
  github: GitHubApi;
  sealer: Sealer;
  /** Directory of the built web app; omitted in API tests. */
  webRoot?: string;
}

/** Context variables set by `requireUser`. */
export type AppEnv = { Variables: { user: User; gh: UserGitHub } };

/**
 * Builds the HTTP app. Routes are added by later modules through this function only.
 * @param deps App dependencies.
 */
export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", securityHeaders);
  app.use("*", requireJsonPost(deps.config.baseUrl));
  app.use("*", limitBody);

  app.get("/healthz", async (c) => {
    try {
      await deps.db.query("select 1");
      return c.text("ok");
    } catch {
      return c.text("database unavailable", 503);
    }
  });

  app.route("/auth", authRoutes(deps));
  app.use("/api/*", requireUser(deps));
  app.get("/api/me", (c) => c.json({ login: c.var.user.login, avatarUrl: c.var.user.avatarUrl }));
  app.route("/api/repos", repoRoutes(deps));
  app.route("/api/classifications", feedbackRoutes(deps));

  if (deps.webRoot) app.use("*", serveWeb(deps.webRoot));

  app.notFound((c) => c.json({ error: "Not found" }, 404));
  app.onError((err, c) => {
    if (err instanceof SessionExpiredError) {
      const { session, options } = authCookies(deps.config);
      deleteCookie(c, session, options);
    }
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    // Postgres unreachable or restarting: tell clients to retry rather than report a bug.
    if (isConnectionError(err)) return c.json({ error: "Service unavailable" }, 503);
    logError(deps.config, err, `${c.req.method} ${c.req.path}`);
    return c.json({ error: "Internal error" }, 500);
  });
  return app;
}
