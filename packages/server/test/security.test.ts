import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { authCookies } from "../src/auth/cookies.js";
import type { Db } from "../src/db.js";
import { BASE, login, makeApp, testConfig } from "./app.js";
import { testDb } from "./db.js";
import { FakeGitHub } from "./fake-github.js";

let t: Awaited<ReturnType<typeof testDb>>;
const gh = new FakeGitHub();
gh.addUser("alice");
gh.installations = [{ id: 1, account: "acme" }];
gh.addRepo("acme/app", { installationId: 1, readers: ["alice"] });
beforeAll(async () => (t = await testDb()));
afterAll(() => t.close());

describe("security", () => {
  it("sets the security headers on every response", async () => {
    const { app } = makeApp(t.db, gh);
    for (const path of ["/healthz", "/api/me", "/auth/login"]) {
      const res = await app.request(`${BASE}${path}`);
      expect(res.headers.get("content-security-policy")).toBe(
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://avatars.githubusercontent.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://github.com",
      );
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  it("rejects POSTs with a foreign Origin, no Origin or a non-JSON body", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    const base = { method: "POST", body: "{}" };
    const cases: Array<Record<string, string>> = [
      { cookie, origin: "https://evil.test", "content-type": "application/json" },
      { cookie, "content-type": "application/json" },
      { cookie, origin: BASE, "content-type": "text/plain" },
    ];
    for (const headers of cases) {
      expect((await app.request(`${BASE}/auth/logout`, { ...base, headers })).status).toBe(403);
    }
  });

  it("rejects bodies over 16 KB with 413", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    const res = await app.request(`${BASE}/auth/logout`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ x: "a".repeat(17 * 1024) }),
    });
    expect(res.status).toBe(413);
  });

  it("reports health from the database", async () => {
    const { app } = makeApp(t.db, gh);
    expect((await app.request(`${BASE}/healthz`)).status).toBe(200);
  });

  it("never leaks error details", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { app } = makeApp(t.db, gh);
    app.get("/boom", () => {
      throw new Error("secret stack client-secret");
    });
    const res = await app.request(`${BASE}/boom`);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error" });
    expect(String(stderr.mock.calls[0]?.[0])).not.toContain("client-secret");
    stderr.mockRestore();
  });

  it("answers 503 when Postgres drops the connection", async () => {
    const down = { query: () => Promise.reject(new Error("Connection terminated unexpectedly")) } as unknown as Db;
    const { app } = makeApp(down, gh);
    const res = await app.request(`${BASE}/api/me`, {
      headers: { cookie: `${authCookies(testConfig()).session}=abc` },
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Service unavailable" });
  });
});
