import type { ClassificationResult, HunkResult } from "@focal-review/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { claimNext, finish } from "../src/store/classifications.js";
import { BASE, login, makeApp, post } from "./app.js";
import { testDb } from "./db.js";
import { FakeGitHub } from "./fake-github.js";
import { enqueue } from "./jobs.js";

const hunk = (fingerprint: string, tier: 1 | 2 | 3): HunkResult => ({
  fingerprint,
  file: "src/a.ts",
  startLine: 1,
  endLine: 2,
  symbol: null,
  parser: "tree-sitter",
  tier,
  reasons: [],
  signals: [],
  complexity: null,
  agentComments: [],
  explanations: [],
});
const result: ClassificationResult = {
  schemaVersion: 1,
  coreVersion: "0.1.0",
  policyHash: "p",
  headSha: "h1",
  degraded: [],
  summary: null,
  hunks: [hunk("fp1", 1), hunk("fp2", 3)],
};

let t: Awaited<ReturnType<typeof testDb>>;
let gh: FakeGitHub;
let app: ReturnType<typeof makeApp>["app"];
let alice: string;
let bob: string;
let doneId: number;
let queuedId: number;
let secretId: number;

beforeAll(async () => (t = await testDb()));
afterAll(() => t.close());
beforeEach(async () => {
  await t.db.query("delete from classifications");
  gh = new FakeGitHub();
  gh.addUser("alice");
  gh.addUser("bob");
  gh.installations = [{ id: 1, account: "acme" }];
  gh.addRepo("acme/app", { installationId: 1, readers: ["alice", "bob"] });
  gh.addRepo("acme/secret", { installationId: 1, readers: ["bob"] });
  ({ app } = makeApp(t.db, gh));
  alice = await login(app, gh, "alice");
  bob = await login(app, gh, "bob");
  const { rows } = await t.db.query<{ id: string }>("select id from users where login = 'alice'");
  const uid = Number(rows[0]!.id);
  const k = { repo: "acme/app", pr: 1, headSha: "h1", policyHash: "p", coreVersion: "0.1.0" };
  doneId = (await enqueue(t.db, k, uid)).job.id;
  const job = (await claimNext(t.db))!;
  expect(job.id).toBe(doneId);
  await finish(t.db, job.id, job.claim!, result);
  queuedId = (await enqueue(t.db, { ...k, pr: 2 }, uid)).job.id;
  secretId = (await enqueue(t.db, { ...k, repo: "acme/secret" }, uid)).job.id;
});

const url = (id: number | string) => `${BASE}/api/classifications/${id}/feedback`;
const send = (id: number, body: unknown, cookie = alice) => app.request(url(id), post(body, cookie));
const read = async (id: number, cookie = alice) =>
  (await app.request(url(id), { headers: { cookie } })).json() as Promise<unknown>;

describe("feedback", () => {
  it("starts empty for every hunk", async () => {
    expect(await read(doneId)).toEqual({
      fp1: { mine: { vote: null, correctTier: null, note: null, reviewed: false }, up: 0, down: 0 },
      fp2: { mine: { vote: null, correctTier: null, note: null, reviewed: false }, up: 0, down: 0 },
    });
  });

  it("keeps each user's latest vote and counts everyone", async () => {
    await send(doneId, { kind: "vote", fingerprint: "fp1", vote: "up" });
    await send(doneId, { kind: "vote", fingerprint: "fp1", vote: "down", correctTier: 2, note: "just a rename" });
    await send(doneId, { kind: "vote", fingerprint: "fp1", vote: "up" }, bob);
    const view = (await read(doneId)) as Record<string, { mine: unknown; up: number; down: number }>;
    expect(view.fp1).toEqual({
      mine: { vote: "down", correctTier: 2, note: "just a rename", reviewed: false },
      up: 1,
      down: 1,
    });
  });

  it("toggles reviewed", async () => {
    await send(doneId, { kind: "reviewed", fingerprint: "fp1", reviewed: true });
    expect(((await read(doneId)) as Record<string, { mine: { reviewed: boolean } }>).fp1!.mine.reviewed).toBe(true);
    await send(doneId, { kind: "reviewed", fingerprint: "fp1", reviewed: false });
    expect(((await read(doneId)) as Record<string, { mine: { reviewed: boolean } }>).fp1!.mine.reviewed).toBe(false);
  });

  it("rejects invalid feedback", async () => {
    for (const body of [
      { kind: "vote", fingerprint: "fp1", vote: "down" },
      { kind: "vote", fingerprint: "nope", vote: "up" },
      { kind: "vote", fingerprint: "fp1", vote: "down", correctTier: 4 },
      { kind: "vote", fingerprint: "fp1", vote: "down", correctTier: 2, note: "x".repeat(2001) },
      { kind: "reviewed", fingerprint: "fp1" },
      { kind: "other", fingerprint: "fp1" },
    ]) {
      expect((await send(doneId, body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
  });

  it("answers 409 before a result exists and 404 for unknown, malformed or unreadable", async () => {
    expect((await send(queuedId, { kind: "vote", fingerprint: "fp1", vote: "up" })).status).toBe(409);
    expect((await app.request(url(999999), { headers: { cookie: alice } })).status).toBe(404);
    const before = gh.calls.length;
    expect((await app.request(url("abc"), { headers: { cookie: alice } })).status).toBe(404);
    expect(gh.calls.slice(before).filter((c) => c.startsWith("canRead"))).toEqual([]);
    expect((await app.request(url(secretId), { headers: { cookie: alice } })).status).toBe(404);
    expect((await app.request(url(secretId), { headers: { cookie: bob } })).status).toBe(409);
  });
});
