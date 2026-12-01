import { randomBytes, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppDeps, AppEnv } from "../app.js";
import { logError } from "../log.js";
import { createSession, deleteSession, pruneExpiredSessions, SESSION_DAYS } from "../store/sessions.js";
import { upsertUser } from "../store/users.js";
import { authCookies } from "./cookies.js";

const sameString = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The callback is a top-level navigation, so failures redirect home with a short code instead of returning JSON. */
const loginFailed = (code: string) => `/?login_error=${code}`;

/**
 * Mounts `/login`, `/callback` and `/logout`.
 * @param deps App dependencies.
 */
export function authRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  const cookies = authCookies(deps.config);

  r.get("/login", (c) => {
    const state = randomBytes(16).toString("base64url");
    setCookie(c, cookies.state, state, { ...cookies.options, maxAge: 600 });
    return c.redirect(deps.github.authorizeUrl(state), 302);
  });

  r.get("/callback", async (c) => {
    const state = c.req.query("state") ?? "";
    const code = c.req.query("code") ?? "";
    const expected = getCookie(c, cookies.state) ?? "";
    deleteCookie(c, cookies.state, cookies.options);
    if (c.req.query("error")) return c.redirect(loginFailed("access_denied"), 302);
    if (!state || !code || !sameString(state, expected)) return c.redirect(loginFailed("invalid_state"), 302);

    const tokens = await deps.github.exchangeCode(code).catch((err: unknown) => {
      logError(deps.config, err, "oauth code exchange");
      return null;
    });
    if (!tokens) return c.redirect(loginFailed("exchange_failed"), 302);
    try {
      const gh = deps.github.forUser(tokens.token);
      const me = await gh.me();
      const allowed = deps.config.allowedOrgs;
      if (allowed.length) {
        const installs = await gh.installations();
        if (!installs.some((i) => allowed.includes(i.account.toLowerCase()))) {
          return c.redirect(loginFailed("not_allowed"), 302);
        }
      }
      const userId = await upsertUser(deps.db, deps.sealer, {
        githubId: me.id,
        login: me.login,
        avatarUrl: me.avatarUrl,
        tokens,
      });
      const previous = getCookie(c, cookies.session);
      if (previous) await deleteSession(deps.db, previous);
      await pruneExpiredSessions(deps.db);
      const raw = await createSession(deps.db, userId);
      setCookie(c, cookies.session, raw, { ...cookies.options, maxAge: SESSION_DAYS * 86_400 });
      return c.redirect("/", 302);
    } catch (err) {
      logError(deps.config, err, "oauth callback");
      return c.redirect(loginFailed("github_error"), 302);
    }
  });

  r.post("/logout", async (c) => {
    const raw = getCookie(c, cookies.session);
    if (raw) await deleteSession(deps.db, raw);
    deleteCookie(c, cookies.session, cookies.options);
    return c.body(null, 204);
  });

  return r;
}
