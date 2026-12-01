import { classify, CORE_VERSION, PolicyError } from "@focal-review/core";
import { parseRepoPolicy } from "@focal-review/github";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createSealer } from "../src/crypto.js";
import type { Db } from "../src/db.js";
import { DiffTooLargeError } from "../src/github/types.js";
import { claimNext, getClassification, type JobKey } from "../src/store/classifications.js";
import { upsertUser } from "../src/store/users.js";
import { runJob, startWorker, type WorkerDeps } from "../src/worker.js";
import { testDb } from "./db.js";
import { FakeGitHub } from "./fake-github.js";
import { enqueue } from "./jobs.js";

const TS_DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,1 +1,2 @@
 export const a = 1;
+export const b = 2;
`;

let t: Awaited<ReturnType<typeof testDb>>;
let userId: number;
let gh: FakeGitHub;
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
beforeEach(async () => {
  await t.db.query("delete from classifications");
  gh = new FakeGitHub();
  const repo = gh.addRepo("acme/app", { installationId: 1, readers: ["alice"] });
  gh.addPull("acme/app", { number: 1, headSha: "h1", baseSha: "b1" }, TS_DIFF);
  repo.files["h1:src/a.ts"] = "export const a = 1;\nexport const b = 2;\n";
});

let stderr: MockInstance<typeof process.stderr.write>;
beforeEach(() => {
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => stderr.mockRestore());

const deps = (over: Partial<WorkerDeps> = {}): WorkerDeps => ({
  db: t.db,
  github: gh,
  config: { llmEnv: {}, secrets: ["topsecret"] },
  createLlm: () => null,
  ...over,
});

const defaultHash = (parseRepoPolicy(null) as { hash: string }).hash;
const key = (over: Partial<JobKey> = {}): JobKey => ({
  repo: "acme/app",
  pr: 1,
  headSha: "h1",
  policyHash: defaultHash,
  coreVersion: CORE_VERSION,
  ...over,
});

/** A classifier that settles only when the job's signal aborts, rejecting with its reason. */
const untilAborted: typeof classify = ({ signal }) =>
  new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason as Error)));

const logged = () => stderr.mock.calls.map((c) => String(c[0])).join("");

async function runOne(k: JobKey, d = deps()) {
  const { job } = await enqueue(t.db, k, userId);
  await runJob(d, (await claimNext(t.db))!);
  return (await getClassification(t.db, job.id))!;
}

describe("runJob", () => {
  it("classifies the PR head with the base-branch policy", async () => {
    const done = await runOne(key());
    expect(done.status).toBe("done");
    expect(done.result!.headSha).toBe("h1");
    expect(done.result!.hunks.length).toBeGreaterThan(0);
  });

  it("finishes a PR with no hunks as done with an empty list", async () => {
    gh.addPull("acme/app", { number: 1, headSha: "h1", baseSha: "b1" }, "");
    const done = await runOne(key());
    expect(done).toMatchObject({ status: "done", result: { hunks: [] } });
  });

  it("fails with the policy error for an invalid .focal.yml", async () => {
    gh.repos.get("acme/app")!.files["b1:.focal.yml"] = "version: 9\n";
    const k = key({ policyHash: parseRepoPolicy("version: 9\n").hash });
    const failed = await runOne(k);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/version/i);
  });

  it("fails when the PR head moved after queueing", async () => {
    gh.addPull("acme/app", { number: 1, headSha: "h2", baseSha: "b1" }, TS_DIFF);
    expect((await runOne(key())).error).toBe("This PR changed after it was queued. Classify it again.");
  });

  it("fails when the job was queued by another core version", async () => {
    expect((await runOne(key({ coreVersion: "0.0.0-old" }))).error).toBe(
      "Focal was updated after this was queued. Classify it again.",
    );
  });

  it("stores a generic, redacted error for unexpected failures", async () => {
    const failing = deps({
      classifyImpl: async () => {
        throw new Error("exploded with topsecret");
      },
    });
    const failed = await runOne(key(), failing);
    expect(failed).toMatchObject({ status: "failed", error: "Classification failed" });
    expect(logged()).toContain("exploded with ***");
    expect(logged()).not.toContain("topsecret");
  });

  it("explains an oversized diff without logging it as unexpected", async () => {
    const tooBig = deps({
      github: {
        forRepo: async (owner, repo) => ({
          ...(await gh.forRepo(owner, repo)),
          getDiff: async () => {
            throw new DiffTooLargeError("Diff is larger than 5 MB");
          },
        }),
      },
    });
    const failed = await runOne(key(), tooBig);
    expect(failed.error).toBe("This PR's diff is too large to classify");
    expect(stderr).not.toHaveBeenCalled();
  });

  it("does not report a 406 from another call as an oversized diff", async () => {
    const failing = deps({
      classifyImpl: async () => {
        throw Object.assign(new Error("not acceptable"), { status: 406 });
      },
    });
    expect((await runOne(key(), failing)).error).toBe("Classification failed");
  });

  it("redacts and caps policy error text before storing it", async () => {
    const failing = deps({
      classifyImpl: async () => {
        throw new PolicyError(`bad value topsecret ${"x".repeat(1000)}`);
      },
    });
    const failed = await runOne(key(), failing);
    expect(failed.error).toContain("***");
    expect(failed.error).not.toContain("topsecret");
    expect(failed.error!.length).toBeLessThanOrEqual(500);
  });

  it("makes no GitHub calls for a job from another core version", async () => {
    const forRepo = vi.fn();
    await runOne(key({ coreVersion: "0.0.0-old" }), deps({ github: { forRepo } }));
    expect(forRepo).not.toHaveBeenCalled();
  });

  it("heartbeats while a long job runs so it is not recovered as stale", async () => {
    const { job } = await enqueue(t.db, key(), userId);
    let fresh: boolean | undefined;
    const slow: typeof classify = async (input) => {
      await t.db.query("update classifications set started_at = now() - interval '11 minutes' where id = $1", [job.id]);
      await new Promise((r) => setTimeout(r, 100));
      const { rows } = await t.db.query<{ fresh: boolean }>(
        "select started_at > now() - interval '1 minute' as fresh from classifications where id = $1",
        [job.id],
      );
      fresh = rows[0]!.fresh;
      return classify(input);
    };
    await runJob(deps({ classifyImpl: slow, heartbeatMs: 10 }), (await claimNext(t.db))!);
    expect(fresh).toBe(true);
    expect((await getClassification(t.db, job.id))!.status).toBe("done");
  });

  it("fails a job that runs past its deadline and aborts its signal", async () => {
    let signal: AbortSignal | undefined;
    const hung: typeof classify = (input) => {
      signal = input.signal;
      return untilAborted(input);
    };
    const failed = await runOne(key(), deps({ classifyImpl: hung, maxJobMs: 50 }));
    expect(failed).toMatchObject({ status: "failed", error: "Classification timed out" });
    expect(signal?.aborted).toBe(true);
  });

  it("stops heartbeating and aborts the job once another run holds it", async () => {
    const { job } = await enqueue(t.db, key(), userId);
    const claimed = (await claimNext(t.db))!;
    await t.db.query("update classifications set claim = claim + 1000 where id = $1", [job.id]);
    const beats: string[] = [];
    const counting = {
      query: (sql: string, params?: unknown[]) => {
        if (sql.includes("set started_at = now()")) beats.push(sql);
        return t.db.query(sql, params);
      },
    } as unknown as Db;
    let signal: AbortSignal | undefined;
    const hung: typeof classify = (input) => {
      signal = input.signal;
      return untilAborted(input);
    };
    await runJob(deps({ db: counting, classifyImpl: hung, heartbeatMs: 10, maxJobMs: 5000 }), claimed);
    expect(beats).toHaveLength(1);
    expect(signal?.aborted).toBe(true);
    expect(logged()).toContain("dropped its result");
  });

  it("retries saving the result once after a dropped connection", async () => {
    let dropped = false;
    const flaky = {
      query: (sql: string, params?: unknown[]) => {
        if (!dropped && sql.includes("status = 'done'")) {
          dropped = true;
          return Promise.reject(Object.assign(new Error("Connection terminated"), { code: "57P01" }));
        }
        return t.db.query(sql, params);
      },
    } as unknown as Db;
    expect((await runOne(key(), deps({ db: flaky }))).status).toBe("done");
    expect(dropped).toBe(true);
  });

  it("treats a save that committed before its reply was lost as saved", async () => {
    let dropped = false;
    const lostReply = {
      query: async (sql: string, params?: unknown[]) => {
        const res = await t.db.query(sql, params);
        if (!dropped && sql.includes("status = 'done'")) {
          dropped = true;
          throw Object.assign(new Error("Connection terminated"), { code: "57P01" });
        }
        return res;
      },
    } as unknown as Db;
    expect((await runOne(key(), deps({ db: lostReply }))).status).toBe("done");
    expect(dropped).toBe(true);
    expect(logged()).not.toContain("dropped its result");
  });

  it("logs and drops a result for a job it no longer holds", async () => {
    const { job } = await enqueue(t.db, key(), userId);
    const claimed = (await claimNext(t.db))!;
    await t.db.query("update classifications set claim = claim + 1000 where id = $1", [job.id]);
    await runJob(deps(), claimed);
    expect(await getClassification(t.db, job.id)).toMatchObject({ status: "running", result: null });
    expect(logged()).toContain("dropped its result");
  });

  it("reports missing access plainly", async () => {
    gh.repos.delete("acme/app");
    expect((await runOne(key())).error).toBe("PR not found, or the Focal app cannot read this repository");
  });
});

describe("startWorker", () => {
  it("runs at most `concurrency` jobs at once and drains the queue", async () => {
    for (const pr of [1, 2, 3, 4]) {
      gh.addPull("acme/app", { number: pr, headSha: `h${pr}`, baseSha: "b1" }, TS_DIFF);
      await enqueue(t.db, key({ pr, headSha: `h${pr}` }), userId);
    }
    let running = 0;
    let peak = 0;
    const slow: typeof classify = async (input) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 50));
      running--;
      return classify(input);
    };
    const w = startWorker(deps({ classifyImpl: slow, concurrency: 2, pollMs: 10 }));
    try {
      const doneCount = async () =>
        (await t.db.query<{ n: number }>("select count(*)::int as n from classifications where status = 'done'"))
          .rows[0]!.n;
      await expect.poll(doneCount, { timeout: 5000 }).toBe(4);
    } finally {
      await w.stop();
    }
    expect(peak).toBe(2);
  });

  it("requeues a hung job on stop after the grace period, without spending an attempt", async () => {
    let finishHung: ((err: Error) => void) | undefined;
    const hung: typeof classify = () => new Promise((_, reject) => (finishHung = reject));
    const { job } = await enqueue(t.db, key(), userId);
    const w = startWorker(deps({ classifyImpl: hung, pollMs: 10, stopGraceMs: 50 }));
    try {
      await expect.poll(async () => (await getClassification(t.db, job.id))!.status, { timeout: 5000 }).toBe("running");
      await expect.poll(() => finishHung, { timeout: 5000 }).toBeDefined();
      await w.stop();
      expect(await getClassification(t.db, job.id)).toMatchObject({ status: "queued", attempts: 0, claim: null });
    } finally {
      finishHung?.(new Error("too late"));
      await w.stop();
    }
    await expect.poll(logged, { timeout: 5000 }).toContain("dropped its result");
    expect((await getClassification(t.db, job.id))!.status).toBe("queued");
  });

  it("returns from stop within the grace period while a poll hangs", async () => {
    let unblock!: () => void;
    const gate = new Promise<void>((r) => (unblock = r));
    const stuck = {
      query: async (sql: string, params?: unknown[]) => {
        await gate;
        return t.db.query(sql, params);
      },
    } as unknown as Db;
    const w = startWorker(deps({ db: stuck, pollMs: 10, stopGraceMs: 50 }));
    try {
      const outcome = await Promise.race([
        w.stop().then(() => "stopped"),
        new Promise((r) => setTimeout(r, 2000, "hung")),
      ]);
      expect(outcome).toBe("stopped");
    } finally {
      unblock();
      await w.stop();
    }
  });
});
