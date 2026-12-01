import { CORE_VERSION } from "@focal-review/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GitHubRateLimitError } from "../src/github/types.js";
import { claimNext, finish } from "../src/store/classifications.js";
import { BASE, login, makeApp, post } from "./app.js";
import { testDb } from "./db.js";
import { FakeGitHub } from "./fake-github.js";

let t: Awaited<ReturnType<typeof testDb>>;
let gh: FakeGitHub;
let app: ReturnType<typeof makeApp>["app"];
let cookie: string;
beforeAll(async () => (t = await testDb()));
afterAll(() => t.close());
beforeEach(async () => {
  await t.db.query("delete from classifications");
  gh = new FakeGitHub();
  gh.addUser("alice");
  gh.installations = [
    { id: 1, account: "acme" },
    { id: 2, account: "other" },
  ];
  gh.addRepo("acme/app", { installationId: 1, readers: ["alice"] });
  gh.addRepo("acme/api", { installationId: 1, readers: ["alice"] });
  gh.addRepo("acme/secret", { installationId: 1, readers: [] });
  gh.addRepo("other/lib", { installationId: 2, readers: ["alice"] });
  gh.addPull("acme/app", { number: 1, headSha: "h1", baseSha: "b1" }, "diff --git a/x b/x\n");
  gh.addPull("acme/app", { number: 2, headSha: "h2", baseSha: "b1", state: "closed", merged: true });
  gh.addPull("acme/app", { number: 3, headSha: "h3", baseSha: "b1" });
  gh.addPull("acme/app", { number: 4, headSha: "h4", baseSha: "b1" });
  ({ app } = makeApp(t.db, gh));
  cookie = await login(app, gh, "alice");
});

const get = (path: string) => app.request(`${BASE}${path}`, { headers: { cookie } });
const classify = (n: number, body: unknown = {}) =>
  app.request(`${BASE}/api/repos/acme/app/pulls/${n}/classify`, post(body, cookie));

describe("repos", () => {
  it("lists readable repos on allowed orgs only", async () => {
    expect(await (await get("/api/repos")).json()).toEqual([{ fullName: "acme/api" }, { fullName: "acme/app" }]);
  });

  it("answers 404 for unreadable or disallowed repos", async () => {
    for (const path of [
      "/api/repos/acme/secret/pulls",
      "/api/repos/other/lib/pulls",
      "/api/repos/acme/app/pulls/999/diff",
    ]) {
      expect((await get(path)).status, path).toBe(404);
    }
  });

  it("answers 404 for a repo GitHub redirects to another org or name", async () => {
    gh.rename("other/lib", "other/moved");
    gh.redirects.set("acme/old", "other/moved");
    gh.rename("acme/api", "acme/api2");
    for (const path of ["/api/repos/acme/old/pulls", "/api/repos/acme/api/pulls"]) {
      expect((await get(path)).status, path).toBe(404);
    }
    expect((await get("/api/repos/ACME/API2/pulls")).status).toBe(200);
  });

  it("answers 503 when GitHub rate limits the user", async () => {
    gh.userError = new GitHubRateLimitError();
    const res = await get("/api/repos/acme/app/pulls");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "GitHub rate limit reached. Try again in a minute." });
  });

  it("answers 404 for malformed targets without any GitHub call", async () => {
    for (const path of [
      "/api/repos/acme/app/pulls/abc",
      "/api/repos/acme/app/pulls/abc/diff",
      "/api/repos/acme/app/pulls/0",
      "/api/repos/acme/app/pulls/99999999999",
      "/api/repos/acme/..%2f/pulls",
      "/api/repos/-bad/app/pulls",
    ]) {
      gh.calls = [];
      expect((await get(path)).status, path).toBe(404);
      expect(gh.calls, path).toEqual([]);
    }
  });

  it("lists open PRs with their newest classification and a stale flag", async () => {
    expect((await classify(1)).status).toBe(202);
    gh.addPull("acme/app", { number: 1, headSha: "h1b", baseSha: "b1" });
    const rows = (await (await get("/api/repos/acme/app/pulls")).json()) as Array<{
      number: number;
      classification: unknown;
    }>;
    expect(rows.map((r) => r.number).sort()).toEqual([1, 3, 4]);
    expect(rows.find((r) => r.number === 1)!.classification).toMatchObject({ status: "queued", stale: true });
    expect(rows.find((r) => r.number === 3)!.classification).toBeNull();
  });
});

describe("PR detail and classify", () => {
  it("shows an unclassified PR, including a closed one", async () => {
    const body = (await (await get("/api/repos/acme/app/pulls/2")).json()) as {
      pull: { state: string };
      classification: unknown;
      policy: { ok: boolean };
    };
    expect(body.pull.state).toBe("closed");
    expect(body.classification).toBeNull();
    expect(body.policy.ok).toBe(true);
  });

  it("reports an invalid policy on the PR view", async () => {
    gh.repos.get("acme/app")!.files["b1:.focal.yml"] = "version: 9\n";
    const body = (await (await get("/api/repos/acme/app/pulls/1")).json()) as {
      policy: { ok: boolean; error: string };
    };
    expect(body.policy.ok).toBe(false);
    expect(body.policy.error).toMatch(/version/i);
  });

  it("queues once and returns the same job to a second click", async () => {
    const a = await classify(1);
    const b = await classify(1);
    expect([a.status, b.status]).toEqual([202, 200]);
    const [ja, jb] = (await Promise.all([a.json(), b.json()])) as Array<{ id: number; coreVersion: string }>;
    expect(ja!.id).toBe(jb!.id);
    expect(ja!.coreVersion).toBe(CORE_VERSION);
  });

  it("shares jobs across URL casing", async () => {
    await classify(1);
    const res = await app.request(`${BASE}/api/repos/ACME/App/pulls/1/classify`, post({}, cookie));
    expect(res.status).toBe(200);
  });

  it("limits a user to 3 active jobs", async () => {
    for (const n of [1, 3, 4]) expect((await classify(n)).status).toBe(202);
    gh.addPull("acme/app", { number: 5, headSha: "h5", baseSha: "b1" });
    const res = await classify(5);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "You have 3 classifications running. Wait for one to finish." });
  });

  it("applies the active job limit to re-runs", async () => {
    await classify(1);
    const job = (await claimNext(t.db))!;
    await finish(t.db, job.id, job.claim!, {
      schemaVersion: 1,
      coreVersion: CORE_VERSION,
      policyHash: job.policyHash,
      headSha: "h1",
      degraded: [],
      summary: null,
      hunks: [],
    });
    await t.db.query("update classifications set finished_at = now() - interval '2 minutes'");
    gh.addPull("acme/app", { number: 5, headSha: "h5", baseSha: "b1" });
    for (const n of [3, 4, 5]) expect((await classify(n)).status).toBe(202);
    const res = await classify(1, { rerun: true });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "You have 3 classifications running. Wait for one to finish." });
  });

  it("returns the active job to a re-run at the limit", async () => {
    const { id } = (await (await classify(1)).json()) as { id: number };
    for (const n of [3, 4]) expect((await classify(n)).status).toBe(202);
    const res = await classify(1, { rerun: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id, status: "queued" });
  });

  it("answers 404 when classifying a missing PR", async () => {
    expect((await classify(999)).status).toBe(404);
  });

  it("re-runs a finished job after the cooldown and rejects early re-runs", async () => {
    const { id } = (await (await classify(1)).json()) as { id: number };
    const job = (await claimNext(t.db))!;
    await finish(t.db, job.id, job.claim!, {
      schemaVersion: 1,
      coreVersion: CORE_VERSION,
      policyHash: job.policyHash,
      headSha: "h1",
      degraded: [],
      summary: null,
      hunks: [],
    });
    expect((await classify(1, { rerun: true })).status).toBe(429);
    await t.db.query("update classifications set finished_at = now() - interval '2 minutes'");
    const again = await classify(1, { rerun: true });
    expect(again.status).toBe(202);
    expect((await again.json()) as { id: number; status: string }).toMatchObject({ id, status: "queued" });
  });

  it("rejects unknown body fields", async () => {
    expect((await classify(1, { rerun: true, extra: 1 })).status).toBe(400);
  });

  it("proxies the diff as text", async () => {
    const res = await get("/api/repos/acme/app/pulls/1/diff");
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await res.text()).toBe("diff --git a/x b/x\n");
  });

  it("lists the PR's review comments and 404s for a missing PR", async () => {
    const comment = {
      id: 5,
      path: "x",
      line: 3,
      side: "RIGHT" as const,
      author: "bob",
      body: "Why?",
      url: "https://github.com/acme/app/pull/1#discussion_r5",
      createdAt: "2026-10-16T00:00:00Z",
      inReplyTo: null,
    };
    gh.repos.get("acme/app")!.comments[1] = [comment];
    expect(await (await get("/api/repos/acme/app/pulls/1/comments")).json()).toEqual([comment]);
    expect((await get("/api/repos/acme/app/pulls/999/comments")).status).toBe(404);
    expect((await get("/api/repos/acme/secret/pulls/1/comments")).status).toBe(404);
  });

  it("answers 413 for a diff over 5 MB", async () => {
    gh.addPull("acme/app", { number: 1, headSha: "h1", baseSha: "b1" }, "x".repeat(5 * 1024 * 1024 + 1));
    const res = await get("/api/repos/acme/app/pulls/1/diff");
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "Diff is larger than 5 MB" });
  });
});
