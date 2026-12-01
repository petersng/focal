import type { Config } from "../config.js";

/**
 * Cookie names and attributes for the deployment. Over https the names carry the `__Host-` prefix,
 * which pins them to this exact host; plain-http localhost (dev, E2E) cannot set Secure cookies, so it keeps bare names.
 * @param config Settings holding the public base URL.
 */
export function authCookies(config: Pick<Config, "baseUrl">) {
  const secure = config.baseUrl.startsWith("https:");
  const prefix = secure ? "__Host-" : "";
  return {
    session: `${prefix}focal_session`,
    state: `${prefix}focal_oauth_state`,
    options: { httpOnly: true, secure, sameSite: "Lax", path: "/" } as const,
  };
}
