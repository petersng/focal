import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HttpError } from "./errors.js";

export const CSP =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://avatars.githubusercontent.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://github.com";

/** Adds CSP, HSTS, nosniff and no-referrer to every response. */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  c.header("Content-Security-Policy", CSP);
  c.header("Strict-Transport-Security", "max-age=31536000");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
};

/**
 * State-changing requests must be same-origin JSON: blocks CSRF via forms and foreign pages.
 * @param baseUrl The public origin the Origin header must equal.
 */
export function requireJsonPost(baseUrl: string): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const type = c.req.header("content-type") ?? "";
      if (c.req.header("origin") !== baseUrl || !/^application\/json(;|$)/i.test(type)) {
        throw new HttpError(403, "Forbidden");
      }
    }
    await next();
  };
}

/** Rejects request bodies over 16 KB with 413. */
export const limitBody = bodyLimit({
  maxSize: 16 * 1024,
  onError: (c) => c.json({ error: "Request body too large" }, 413),
});
