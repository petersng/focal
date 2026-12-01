import type { Hono } from "hono";
import type { Config } from "../src/config.js";
import { authCookies } from "../src/auth/cookies.js";
import { createApp, type AppDeps, type AppEnv } from "../src/app.js";
import { createSealer } from "../src/crypto.js";
import type { Db } from "../src/db.js";
import type { FakeGitHub } from "./fake-github.js";

export const BASE = "https://focal.test";
/** Cookie names the test app uses (`__Host-` prefixed over https). */
export const COOKIES = authCookies({ baseUrl: BASE });

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    databaseUrl: "unused",
    baseUrl: BASE,
    secretKey: Buffer.alloc(32, 3),
    allowedOrgs: ["acme"],
    githubAppId: "1",
    githubPrivateKey: "pk",
    githubClientId: "Iv1.test",
    githubClientSecret: "client-secret",
    llmEnv: {},
    secrets: ["client-secret", "pk"],
    ...overrides,
  };
}

export function makeApp(db: Db, gh: FakeGitHub, overrides: Partial<AppDeps> = {}) {
  const config = overrides.config ?? testConfig();
  const deps: AppDeps = { config, db, github: gh, sealer: createSealer(config.secretKey), ...overrides };
  return { app: createApp(deps), deps };
}

const cookieOf = (res: Response, name: string) =>
  res.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${name}=`))
    ?.split(";")[0] ?? null;

/** Runs the OAuth round trip against the fake and returns the session cookie header value. */
export async function login(app: Hono<AppEnv>, gh: FakeGitHub, who: string): Promise<string> {
  gh.nextLogin = who;
  const start = await app.request(`${BASE}/auth/login`);
  const state = cookieOf(start, COOKIES.state)!;
  const cb = await app.request(`${BASE}${start.headers.get("location")!}`, { headers: { cookie: state } });
  const session = cookieOf(cb, COOKIES.session);
  if (!session) throw new Error(`login failed: ${cb.status} ${await cb.text()}`);
  return session;
}

/** A JSON POST that passes the Origin and content-type checks. */
export const post = (body: unknown, cookie: string): RequestInit => ({
  method: "POST",
  headers: { cookie, origin: BASE, "content-type": "application/json" },
  body: JSON.stringify(body),
});
