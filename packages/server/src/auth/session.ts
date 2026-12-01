import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { AppDeps, AppEnv } from "../app.js";
import { isConnectionError } from "../db.js";
import { HttpError, SessionExpiredError } from "../errors.js";
import { GitHubAuthError, type UserGitHub } from "../github/types.js";
import { logError } from "../log.js";
import { deleteUserSessions, findSession } from "../store/sessions.js";
import { authCookies } from "./cookies.js";
import { getUser, updateTokens, type User, type UserTokens } from "../store/users.js";

const EARLY_REFRESH_MS = 60_000;

type Refreshes = Map<number, Promise<UserTokens>>;

/** OAuth error bodies map to 400, an invalid grant to 401; 429, other 4xx and 5xx are transient. */
const isRevocation = (err: unknown) => {
  const status = (err as { status?: unknown }).status;
  return status === 400 || status === 401;
};

/**
 * Wraps the user's GitHub client so a 401 (or a token about to expire) triggers one refresh.
 * Refresh tokens are single use, so refreshes are shared per user across concurrent requests
 * and a request whose token was already rotated just adopts the stored one. A missing refresh
 * token or a refresh GitHub rejects means the authorization is gone: all sessions are deleted.
 */
function refreshingGitHub(deps: AppDeps, user: User, refreshes: Refreshes): UserGitHub {
  let current = deps.github.forUser(user.tokens.token);

  const adopt = (tokens: UserTokens) => {
    user.tokens = tokens;
    current = deps.github.forUser(tokens.token);
  };

  const expire = async (): Promise<never> => {
    await deleteUserSessions(deps.db, user.id);
    throw new SessionExpiredError();
  };

  const latest = async () => (await getUser(deps.db, deps.sealer, user.id))?.tokens;

  /** The refresh token is already spent, so a failed write is retried once and logged before it surfaces. */
  const persist = async (tokens: UserTokens) => {
    try {
      await updateTokens(deps.db, deps.sealer, user.id, tokens);
    } catch {
      try {
        await updateTokens(deps.db, deps.sealer, user.id, tokens);
      } catch (err) {
        logError(deps.config, err, "persist refreshed tokens");
        throw err;
      }
    }
  };

  /** Returns tokens newer than `failedToken`, refreshing only if it is still the stored one. */
  const rotate = async (failedToken: string): Promise<UserTokens> => {
    const stored = await latest();
    if (!stored) return expire();
    if (stored.token !== failedToken) return stored;
    if (!stored.refreshToken) return expire();
    try {
      const tokens = await deps.github.refresh(stored.refreshToken);
      await persist(tokens);
      return tokens;
    } catch (err) {
      const rotated = await latest();
      if (rotated && rotated.token !== failedToken) return rotated;
      if (isRevocation(err)) return expire();
      throw err;
    }
  };

  const refresh = async (failedToken: string) => {
    let shared = refreshes.get(user.id);
    if (!shared) {
      const started: Promise<UserTokens> = rotate(failedToken).finally(() => {
        if (refreshes.get(user.id) === started) refreshes.delete(user.id);
      });
      refreshes.set(user.id, started);
      shared = started;
    }
    adopt(await shared);
  };

  const call =
    <K extends keyof UserGitHub>(k: K) =>
    async (...args: Parameters<UserGitHub[K]>): Promise<Awaited<ReturnType<UserGitHub[K]>>> => {
      const run = () => (current[k] as (...a: unknown[]) => Promise<Awaited<ReturnType<UserGitHub[K]>>>)(...args);
      const expiresAt = user.tokens.expiresAt?.getTime();
      if (expiresAt !== undefined && expiresAt - Date.now() < EARLY_REFRESH_MS) {
        await refresh(user.tokens.token).catch((err: unknown) => {
          // The token may still work; only a revoked authorization ends the request.
          if (err instanceof SessionExpiredError) throw err;
          logError(deps.config, err, "early token refresh");
        });
      }
      const failedToken = user.tokens.token;
      try {
        return await run();
      } catch (err) {
        if (!(err instanceof GitHubAuthError)) throw err;
        await refresh(failedToken);
        try {
          return await run();
        } catch (again) {
          if (!(again instanceof GitHubAuthError)) throw again;
          return expire();
        }
      }
    };

  return {
    me: call("me"),
    installations: call("installations"),
    installationRepos: call("installationRepos"),
    canRead: call("canRead"),
    openPulls: call("openPulls"),
    pull: call("pull"),
    readFile: call("readFile"),
    diff: call("diff"),
    reviewComments: call("reviewComments"),
  };
}

/**
 * Loads the session's user and a refreshing GitHub client onto the context, or answers 401.
 * @param deps App dependencies.
 */
export function requireUser(deps: AppDeps): MiddlewareHandler<AppEnv> {
  const refreshes: Refreshes = new Map();
  const cookies = authCookies(deps.config);
  return async (c, next) => {
    const raw = getCookie(c, cookies.session);
    const session = raw ? await findSession(deps.db, raw) : null;
    let user: User | null;
    try {
      user = session ? await getUser(deps.db, deps.sealer, session.userId) : null;
    } catch (err) {
      if (isConnectionError(err)) throw err;
      // Tokens sealed under another key or corrupt: treat as logged out so the client can sign in again.
      logError(deps.config, err, "open stored tokens");
      throw new SessionExpiredError();
    }
    if (!user) throw new HttpError(401, "Not logged in");
    c.set("user", user);
    c.set("gh", refreshingGitHub(deps, user, refreshes));
    await next();
  };
}
