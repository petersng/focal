import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { MiddlewareHandler } from "hono";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

const isApiPath = (path: string) =>
  ["/api", "/auth"].some((prefix) => path === prefix || path.startsWith(`${prefix}/`));

/**
 * Serves the built web app. Only allowlisted extensions inside `root` are served; a missing allowlisted file or `/assets/` path is a 404, and every other GET outside
 * `/api` and `/auth` gets `index.html` so client-side routes work.
 * @param root Directory of the built web app.
 */
export function serveWeb(root: string): MiddlewareHandler {
  const base = resolve(root);
  const assets = resolve(base, "assets") + sep;
  return async (c, next) => {
    const path = c.req.path;
    if ((c.req.method !== "GET" && c.req.method !== "HEAD") || isApiPath(path)) return next();
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      decoded = "/";
    }
    const file = resolve(base, `.${decoded}`);
    const type = TYPES[extname(file)];
    if (type && file.startsWith(base + sep)) {
      const body = await readFile(file).catch(() => null);
      if (body) {
        const cache = file.startsWith(assets) ? "public, max-age=31536000, immutable" : "no-cache";
        return c.body(body, 200, { "content-type": type, "cache-control": cache });
      }
      return c.notFound();
    }
    if (decoded.startsWith("/assets/")) return c.notFound();
    const index = await readFile(resolve(base, "index.html")).catch(() => null);
    if (!index) return next();
    return c.body(index, 200, { "content-type": TYPES[".html"]!, "cache-control": "no-cache" });
  };
}
