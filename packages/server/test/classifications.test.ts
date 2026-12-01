import type { ClassificationResult } from "@focal-review/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSealer } from "../src/crypto.js";
import {
  claimNext,
  currentFor,
  enqueueWithinLimit,
  fail,
  finish,
  getClassification,
  heartbeat,
  latestByPr,
  recoverStale,
  releaseClaim,
  requeueForRerun,
  UNREADABLE_RESULT_ERROR,
  type JobKey,
} from "../src/store/classifications.js";
import { upsertUser } from "../src/store/users.js";
import { testDb } from "./db.js";
import { enqueue } from "./jobs.js";

let t: Awaited<ReturnType<typeof testDb>>;
let userId: number;
beforeAll(async () => {
  t = await testDb();
  userId = await upsertUser(t.db, createSealer(Buffer.alloc(32, 1)), {
    githubId: 1,
    login: "alice",
    avatarUrl: "",
    tokens: { token: "x", refreshToken: null, expiresAt: null },
  });
});
afterAll(() => t.close());
beforeEach(() => t.db.query("delete from classifications"));

const key = (over: Partial<JobKey> = {}): JobKey => ({
  repo: "acme/app",
  pr: 1,
  headSha: "h1",
  policyHash: "p1",
  coreVersion: "0.1.0",
  ...over,
});
const result = (headSha = "h1"): ClassificationResult => ({
  schemaVersion: 1,
  coreVersion: "0.1.0",
  policyHash: "p1",
  headSha,
  degraded: [],
  summary: null,
  hunks: [],
});

describe("classification jobs", () => {
  it("dedupes concurrent enqueues of the same key", async () => {
    const [a, b] = await Promise.all([enqueue(t.db, key(), userId), enqueue(t.db, key(), userId)]);
    expect(a.job.id).toBe(b.job.id);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
  });

  it("lets two workers claim different jobs", async () => {
    await enqueue(t.db, key({ pr: 1 }), userId);
    await enqueue(t.db, key({ pr: 2 }), userId);
    const [a, b] = await Promise.all([claimNext(t.db), claimNext(t.db)]);
    expect(new Set([a!.id, b!.id]).size).toBe(2);
    expect(a!.status).toBe("running");
    expect(a!.attempts).toBe(1);
    expect(await claimNext(t.db)).toBeNull();
  });

  it("finishes and fails jobs", async () => {
    const { job } = await enqueue(t.db, key(), userId);
    expect(await finish(t.db, job.id, (await claimNext(t.db))!.claim!, result())).toBe(true);
    expect(await getClassification(t.db, job.id)).toMatchObject({ status: "done", result: result() });
    const { job: other } = await enqueue(t.db, key({ pr: 9 }), userId);
    expect(await fail(t.db, other.id, (await claimNext(t.db))!.claim!, "boom")).toBe(true);
    expect(await getClassification(t.db, other.id)).toMatchObject({ status: "failed", error: "boom" });
  });

  it("requeues a stale running job once, then fails it", async () => {
    const { job } = await enqueue(t.db, key(), userId);
    await claimNext(t.db);
    const age = () =>
      t.db.query("update classifications set started_at = now() - interval '11 minutes' where id = $1", [job.id]);
    await age();
    expect(await recoverStale(t.db)).toEqual({ requeued: 1, failed: 0 });
    expect((await getClassification(t.db, job.id))!.status).toBe("queued");
    await claimNext(t.db);
    await age();
    expect(await recoverStale(t.db)).toEqual({ requeued: 0, failed: 1 });
    expect(await getClassification(t.db, job.id)).toMatchObject({
      status: "failed",
      error: "Classification timed out",
    });
  });

  it("ignores a late finish or fail from a worker whose job was re-claimed", async () => {
    const { job } = await enqueue(t.db, key(), userId);
    const first = (await claimNext(t.db))!.claim!;
    await t.db.query("update classifications set started_at = now() - interval '11 minutes' where id = $1", [job.id]);
    await recoverStale(t.db);
    await claimNext(t.db);
    expect(await finish(t.db, job.id, first, result())).toBe(false);
    expect(await fail(t.db, job.id, first, "late")).toBe(false);
    expect(await getClassification(t.db, job.id)).toMatchObject({ status: "running", attempts: 2, result: null });
  });

  it("rejects a late finish from a run that started before a re-run", async () => {
    const { job } = await enqueue(t.db, key(), userId);
    const stale = (await claimNext(t.db))!.claim!;
    await fail(t.db, job.id, stale, "boom");
    expect(await requeueForRerun(t.db, key(), userId)).toBe("requeued");
    const rerun = (await claimNext(t.db))!;
    // Same attempt number as the first run, so only the claim tells them apart.
    expect(rerun.attempts).toBe(1);
    expect(await finish(t.db, job.id, stale, result())).toBe(false);
    expect(await getClassification(t.db, job.id)).toMatchObject({ status: "running", result: null });
    expect(await finish(t.db, job.id, rerun.claim!, result())).toBe(true);
  });

  it("keeps a heartbeating job out of stale recovery", async () => {
    const { job } = await enqueue(t.db, key(), userId);
    const { claim } = (await claimNext(t.db))!;
    await t.db.query("update classifications set started_at = now() - interval '11 minutes' where id = $1", [job.id]);
    expect(await heartbeat(t.db, job.id, claim! + 1)).toBe(false);
    expect(await heartbeat(t.db, job.id, claim!)).toBe(true);
    expect(await recoverStale(t.db)).toEqual({ requeued: 0, failed: 0 });
    expect((await getClassification(t.db, job.id))!.status).toBe("running");
  });

  it("releases a held job back to the queue without spending an attempt", async () => {
    const { job } = await enqueue(t.db, key(), userId);
    const { claim } = (await claimNext(t.db))!;
    expect(await releaseClaim(t.db, job.id, claim!)).toBe(true);
    expect(await getClassification(t.db, job.id)).toMatchObject({ status: "queued", attempts: 0, claim: null });
    expect(await finish(t.db, job.id, claim!, result())).toBe(false);
    expect(await releaseClaim(t.db, job.id, claim!)).toBe(false);
  });

  it("counts only a user's queued and running jobs toward the limit", async () => {
    await enqueue(t.db, key({ pr: 1 }), userId);
    await enqueue(t.db, key({ pr: 2 }), userId);
    const { job } = await enqueue(t.db, key({ pr: 3 }), userId);
    await claimNext(t.db);
    await t.db.query("update classifications set status = 'done' where id = $1", [job.id]);
    expect(await enqueueWithinLimit(t.db, key({ pr: 4 }), userId, 3)).toMatchObject({ created: true });
    expect(await enqueueWithinLimit(t.db, key({ pr: 5 }), userId, 3)).toBe("limit");
  });

  it("marks an older head or policy as stale", async () => {
    const { job } = await enqueue(t.db, key({ headSha: "old" }), userId);
    await finish(t.db, job.id, (await claimNext(t.db))!.claim!, result("old"));
    expect(await currentFor(t.db, key({ headSha: "new" }))).toMatchObject({
      stale: true,
      classification: { id: job.id },
    });
    expect(await currentFor(t.db, key({ headSha: "old" }))).toMatchObject({ stale: false });
    expect(await currentFor(t.db, key({ pr: 77 }))).toEqual({ classification: null, stale: false });
  });

  it("returns the newest classification per PR", async () => {
    await enqueue(t.db, key({ pr: 1, headSha: "a" }), userId);
    const { job: newer } = await enqueue(t.db, key({ pr: 1, headSha: "b" }), userId);
    await enqueue(t.db, key({ pr: 2 }), userId);
    const map = await latestByPr(t.db, "acme/app", [1, 2, 3]);
    expect(map.get(1)!.id).toBe(newer.id);
    expect(map.has(2)).toBe(true);
    expect(map.has(3)).toBe(false);
  });

  it("lists other PRs when one stored result no longer parses", async () => {
    const { job: bad } = await enqueue(t.db, key({ pr: 1 }), userId);
    const { job: good } = await enqueue(t.db, key({ pr: 2 }), userId);
    await t.db.query("update classifications set status = 'done', result = $2 where id = $1", [
      bad.id,
      JSON.stringify({ bogus: true }),
    ]);
    await t.db.query("update classifications set status = 'done', result = $2 where id = $1", [
      good.id,
      JSON.stringify(result()),
    ]);
    const map = await latestByPr(t.db, "acme/app", [1, 2]);
    expect(map.get(1)).toMatchObject({ status: "failed", result: null, error: UNREADABLE_RESULT_ERROR });
    expect(map.get(2)).toMatchObject({ status: "done", result: result() });
  });

  it("enforces the per-user active limit atomically under concurrent requests", async () => {
    const outcomes = await Promise.all([1, 2, 3, 4, 5].map((pr) => enqueueWithinLimit(t.db, key({ pr }), userId, 2)));
    expect(outcomes.filter((o) => o === "limit")).toHaveLength(3);
    const { rows } = await t.db.query<{ n: number }>(
      "select count(*)::int as n from classifications where status in ('queued', 'running')",
    );
    expect(rows[0]!.n).toBe(2);
    const existing = outcomes.find((o) => o !== "limit")!;
    expect(await enqueueWithinLimit(t.db, key({ pr: existing.job.pr }), userId, 2)).toMatchObject({
      created: false,
      job: { id: existing.job.id },
    });
  });

  it("applies the limit to a re-run only when it would requeue", async () => {
    const { job } = await enqueue(t.db, key({ pr: 1 }), userId);
    await enqueue(t.db, key({ pr: 2 }), userId);
    expect(await requeueForRerun(t.db, key({ pr: 2 }), userId, 1)).toBe("active");
    await t.db.query("update classifications set status = 'failed' where id = $1", [job.id]);
    expect(await requeueForRerun(t.db, key({ pr: 1 }), userId, 1)).toBe("limit");
    expect((await getClassification(t.db, job.id))!.status).toBe("failed");
    expect(await requeueForRerun(t.db, key({ pr: 1 }), userId, 2)).toBe("requeued");
  });

  it("requeues a finished job for a re-run only after the cooldown, keeping its id", async () => {
    expect(await requeueForRerun(t.db, key(), userId)).toBe("none");
    const { job } = await enqueue(t.db, key(), userId);
    expect(await requeueForRerun(t.db, key(), userId)).toBe("active");
    await finish(t.db, job.id, (await claimNext(t.db))!.claim!, result());
    expect(await requeueForRerun(t.db, key(), userId)).toBe("too_soon");
    await t.db.query("update classifications set finished_at = now() - interval '61 seconds'");
    expect(await requeueForRerun(t.db, key(), userId)).toBe("requeued");
    expect(await getClassification(t.db, job.id)).toMatchObject({
      status: "queued",
      result: null,
      attempts: 0,
      claim: null,
    });
  });

  it("retries a failed job without waiting for the cooldown", async () => {
    const { job } = await enqueue(t.db, key({ pr: 5 }), userId);
    await fail(t.db, job.id, (await claimNext(t.db))!.claim!, "boom");
    expect(await requeueForRerun(t.db, key({ pr: 5 }), userId)).toBe("requeued");
  });
});
