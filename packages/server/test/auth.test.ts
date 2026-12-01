import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubRateLimitError } from "../src/github/types.js";
import { hashSessionId } from "../src/store/sessions.js";
import { BASE, COOKIES, login, makeApp, post, testConfig } from "./app.js";
import { testDb } from "./db.js";
import { FakeGitHub } from "./fake-github.js";

let t: Awaited<ReturnType<typeof testDb>>;
let gh: FakeGitHub;
beforeAll(async () => (t = await testDb()));
afterAll(() => t.close());
beforeEach(() => {
  gh = new FakeGitHub();
  gh.addUser("alice");
  gh.addUser("mallory");
  gh.installations = [
    { id: 1, account: "acme" },
    { id: 2, account: "evil" },
  ];
  gh.addRepo("acme/app", { installationId: 1, readers: ["alice"] });
  gh.addRepo("evil/x", { installationId: 2, readers: ["mallory"] });
});

describe("login", () => {
  it("sets a state cookie and redirects to the authorize URL", async () => {
    const { app } = makeApp(t.db, gh);
    const res = await app.request(`${BASE}/auth/login`);
    expect(res.status).toBe(302);
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIES.state}=`))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(res.headers.get("location")).toContain("state=");
  });

  it("logs in, sets a 30-day session cookie and serves /api/me", async () => {
    const { app } = makeApp(t.db, gh);
    const start = await app.request(`${BASE}/auth/login`);
    const state = start.headers.getSetCookie()[0]!.split(";")[0]!;
    const cb = await app.request(`${BASE}${start.headers.get("location")!}`, { headers: { cookie: state } });
    const set = cb.headers.getSetCookie().find((c) => c.startsWith(`${COOKIES.session}=`))!;
    for (const attr of ["Max-Age=2592000", "HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) {
      expect(set).toContain(attr);
    }
    const cookie = await login(app, gh, "alice");
    const me = await app.request(`${BASE}/api/me`, { headers: { cookie } });
    expect(await me.json()).toEqual({ login: "alice", avatarUrl: expect.stringContaining("alice") as unknown });
  });

  it("rejects a callback whose state does not match the cookie", async () => {
    const { app } = makeApp(t.db, gh);
    const res = await app.request(`${BASE}/auth/callback?code=alice&state=forged`, {
      headers: { cookie: `${COOKIES.state}=real` },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?login_error=invalid_state");
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${COOKIES.session}=`))).toBe(false);
  });

  it.each([
    ["a missing state cookie", "code=alice&state=s", undefined, "invalid_state"],
    ["a missing code", "state=s", `${COOKIES.state}=s`, "invalid_state"],
    ["an authorization denied by the user", "error=access_denied&state=s", `${COOKIES.state}=s`, "access_denied"],
    ["a failed code exchange", "code=nobody&state=s", `${COOKIES.state}=s`, "exchange_failed"],
  ])("redirects home with a code on %s", async (_name, query, cookie, code) => {
    const { app } = makeApp(t.db, gh);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const res = await app.request(`${BASE}/auth/callback?${query}`, { headers: cookie ? { cookie } : {} });
    stderr.mockRestore();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/?login_error=${code}`);
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${COOKIES.session}=`))).toBe(false);
  });

  it("redirects home when GitHub fails after the code exchange", async () => {
    const { app } = makeApp(t.db, gh);
    const start = await app.request(`${BASE}/auth/login`);
    const state = start.headers.getSetCookie()[0]!.split(";")[0]!;
    gh.nextLogin = "alice";
    gh.userError = new GitHubRateLimitError();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const res = await app.request(`${BASE}${start.headers.get("location")!}`, { headers: { cookie: state } });
    stderr.mockRestore();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?login_error=github_error");
  });

  it("logs the failure of a code exchange", async () => {
    const { app } = makeApp(t.db, gh);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await app.request(`${BASE}/auth/callback?code=nobody&state=s`, { headers: { cookie: `${COOKIES.state}=s` } });
    const logged = stderr.mock.calls.map(String).join("");
    stderr.mockRestore();
    expect(logged).toContain("bad_verification_code");
  });

  it("uses the __Host- prefix with Path=/ and no Domain", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = (await app.request(`${BASE}/auth/login`)).headers.getSetCookie()[0]!;
    expect(cookie).toMatch(/^__Host-focal_oauth_state=/);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).not.toMatch(/Domain=/i);
  });

  it("keeps bare cookie names over plain-http localhost", async () => {
    const config = testConfig({ baseUrl: "http://localhost:3000" });
    const { app } = makeApp(t.db, gh, { config });
    const set = (await app.request("http://localhost:3000/auth/login")).headers.getSetCookie()[0]!;
    expect(set).toMatch(/^focal_oauth_state=/);
    expect(set).not.toMatch(/Secure/i);
  });

  it("deletes the previous session on re-login and prunes expired ones", async () => {
    const { app } = makeApp(t.db, gh);
    const first = await login(app, gh, "alice");
    const stale = await login(app, gh, "alice");
    await t.db.query("update sessions set expires_at = now() - interval '1 day' where id = $1", [
      hashSessionId(stale.split("=")[1]!),
    ]);
    const start = await app.request(`${BASE}/auth/login`);
    const state = start.headers.getSetCookie()[0]!.split(";")[0]!;
    await app.request(`${BASE}${start.headers.get("location")!}`, { headers: { cookie: `${state}; ${first}` } });
    const { rows } = await t.db.query<{ id: string }>("select id from sessions");
    const ids = rows.map((r) => r.id);
    expect(ids).not.toContain(hashSessionId(first.split("=")[1]!));
    expect(ids).not.toContain(hashSessionId(stale.split("=")[1]!));
  });

  it("matches the allowlist case-insensitively", async () => {
    gh.installations = [{ id: 1, account: "ACME" }];
    const { app } = makeApp(t.db, gh);
    await expect(login(app, gh, "alice")).resolves.toMatch(/^__Host-focal_session=/);
  });

  it("refuses users without an installation on an allowed org", async () => {
    const { app } = makeApp(t.db, gh);
    gh.nextLogin = "mallory";
    const start = await app.request(`${BASE}/auth/login`);
    const state = start.headers.getSetCookie()[0]!.split(";")[0]!;
    const res = await app.request(`${BASE}${start.headers.get("location")!}`, { headers: { cookie: state } });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?login_error=not_allowed");
  });

  it("allows anyone when the allowlist is empty", async () => {
    const { app } = makeApp(t.db, gh, { config: testConfig({ allowedOrgs: [] }) });
    await expect(login(app, gh, "mallory")).resolves.toMatch(/^__Host-focal_session=/);
  });

  it("logs out", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    const res = await app.request(`${BASE}/auth/logout`, post({}, cookie));
    expect(res.status).toBe(204);
    expect(res.headers.getSetCookie().some((c) => /^__Host-focal_session=;/.test(c) || /Max-Age=0/i.test(c))).toBe(
      true,
    );
    expect((await app.request(`${BASE}/api/me`, { headers: { cookie } })).status).toBe(401);
  });
});

describe("requireUser", () => {
  it("answers 401 without a session", async () => {
    const { app } = makeApp(t.db, gh);
    expect((await app.request(`${BASE}/api/me`)).status).toBe(401);
    expect((await app.request(`${BASE}/api/me`, { headers: { cookie: `${COOKIES.session}=nope` } })).status).toBe(401);
  });

  it("refreshes a rejected token once and keeps the session", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    for (const tok of gh.calls.map((c) => c.split(":").at(-1)!)) gh.revoked.add(tok);
    const res = await app.request(`${BASE}/api/repos`, { headers: { cookie } });
    expect(res.status).toBe(200);
  });

  const expireSoon = (cookie: string, seconds: number) =>
    t.db.query(
      "update users set token_expires_at = now() + make_interval(secs => $1) where id = (select user_id from sessions where id = $2)",
      [seconds, hashSessionId(cookie.split("=")[1]!)],
    );

  it("refreshes ahead of time when the token expires within a minute", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    await expireSoon(cookie, 30);
    expect((await app.request(`${BASE}/api/repos`, { headers: { cookie } })).status).toBe(200);
    expect(gh.refreshCalls).toBe(1);
  });

  it("carries on with the current token when the early refresh fails transiently", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    await expireSoon(cookie, 30);
    gh.refreshError = Object.assign(new Error("transient"), { status: 502 });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const res = await app.request(`${BASE}/api/repos`, { headers: { cookie } });
    stderr.mockRestore();
    expect(res.status).toBe(200);
  });

  it("ends the session when the refreshed token is rejected too", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    const issued = gh.calls.map((c) => c.split(":").at(-1)!);
    for (const tok of issued) gh.revoked.add(tok);
    gh.revoked.add(`tok-alice-${Number(issued[0]!.split("-").at(-1)) + 1}`);
    const res = await app.request(`${BASE}/api/repos`, { headers: { cookie } });
    expect(res.status).toBe(401);
    const { rows } = await t.db.query("select 1 from sessions where id = $1", [hashSessionId(cookie.split("=")[1]!)]);
    expect(rows).toHaveLength(0);
  });

  it("treats tokens that cannot be decrypted as no session", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    await t.db.query("update users set token_enc = '\\x00'::bytea || token_enc");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const res = await app.request(`${BASE}/api/me`, { headers: { cookie } });
    stderr.mockRestore();
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie().some((c) => /^__Host-focal_session=;/.test(c) || /Max-Age=0/i.test(c))).toBe(
      true,
    );
  });

  it("answers 503 and keeps the session when the database drops the connection", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    const original = t.db.query.bind(t.db);
    const dropped = Object.assign(new Error("Connection terminated"), { code: "57P01" });
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- pg overloads include a void callback form
    const spy = vi.spyOn(t.db, "query").mockImplementation(async (text, params) => {
      if (String(text).includes("from users")) throw dropped;
      return original(text, params);
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const res = await app.request(`${BASE}/api/me`, { headers: { cookie } });
    stderr.mockRestore();
    spy.mockRestore();
    expect(res.status).toBe(503);
    const { rows } = await t.db.query("select 1 from sessions");
    expect(rows.length).toBeGreaterThan(0);
  });

  it("shares one refresh between concurrent requests with single-use refresh tokens", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    for (const tok of gh.calls.map((c) => c.split(":").at(-1)!)) gh.revoked.add(tok);
    const get = () => app.request(`${BASE}/api/repos`, { headers: { cookie } });
    const statuses = (await Promise.all([get(), get(), get()])).map((r) => r.status);
    expect(statuses).toEqual([200, 200, 200]);
    expect(gh.refreshCalls).toBe(1);
    expect((await get()).status).toBe(200);
  });

  it.each([429, 502])("keeps the session when refresh fails with status %i", async (status) => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    for (const tok of gh.calls.map((c) => c.split(":").at(-1)!)) gh.revoked.add(tok);
    gh.refreshError = Object.assign(new Error("transient"), { status });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const res = await app.request(`${BASE}/api/repos`, { headers: { cookie } });
    stderr.mockRestore();
    expect(res.status).toBe(500);
    const raw = cookie.split("=")[1]!;
    const { rows } = await t.db.query("select 1 from sessions where id = $1", [hashSessionId(raw)]);
    expect(rows).toHaveLength(1);
  });

  it("deletes every session of the user when refresh fails (revoked authorization)", async () => {
    const { app } = makeApp(t.db, gh);
    const cookie = await login(app, gh, "alice");
    for (const tok of gh.calls.map((c) => c.split(":").at(-1)!)) gh.revoked.add(tok);
    gh.failRefresh = true;
    const res = await app.request(`${BASE}/api/repos`, { headers: { cookie } });
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie().some((c) => /^__Host-focal_session=;/.test(c) || /Max-Age=0/i.test(c))).toBe(
      true,
    );
    const raw = cookie.split("=")[1]!;
    const { rows } = await t.db.query("select 1 from sessions where id = $1", [hashSessionId(raw)]);
    expect(rows).toHaveLength(0);
  });
});
