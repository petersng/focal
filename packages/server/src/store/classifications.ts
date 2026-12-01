import { ClassificationResultSchema, type ClassificationResult } from "@focal-review/core";
import type pg from "pg";
import { transaction, withClient, type Db } from "../db.js";

export type JobStatus = "queued" | "running" | "done" | "failed";

/** Identifies one classification: the same PR head, policy and core version always give the same result. */
export interface JobKey {
  repo: string;
  pr: number;
  headSha: string;
  policyHash: string;
  coreVersion: string;
}

export interface Classification extends JobKey {
  id: number;
  status: JobStatus;
  attempts: number;
  /** Token of the worker run that holds this job, set on each claim. Writes from older runs are rejected. */
  claim: number | null;
  result: ClassificationResult | null;
  error: string | null;
  createdBy: number | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export const STALE_RUNNING_MINUTES = 10;
export const MAX_ATTEMPTS = 2;
export const RERUN_COOLDOWN_SECONDS = 60;
/** Shown for a stored result the current schema cannot read. */
export const UNREADABLE_RESULT_ERROR = "This result can no longer be read. Classify it again.";

/** Advisory lock class for per-user job limits; the second key is the user id. */
const USER_LOCK_CLASS = 7_142_002;

interface Row {
  id: string;
  repo: string;
  pr: number;
  head_sha: string;
  policy_hash: string;
  core_version: string;
  status: JobStatus;
  attempts: number;
  claim: string | null;
  result: unknown;
  error: string | null;
  created_by: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

type Queryable = Pick<pg.PoolClient, "query">;

function toClassification(r: Row): Classification {
  const base = {
    id: Number(r.id),
    repo: r.repo,
    pr: r.pr,
    headSha: r.head_sha,
    policyHash: r.policy_hash,
    coreVersion: r.core_version,
    status: r.status,
    attempts: r.attempts,
    claim: r.claim === null ? null : Number(r.claim),
    result: null,
    error: r.error,
    createdBy: r.created_by === null ? null : Number(r.created_by),
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
  if (r.result === null) return base;
  // Parsed so rows written by an older core still get schema defaults; one unreadable row must not break a list.
  const parsed = ClassificationResultSchema.safeParse(r.result);
  return parsed.success
    ? { ...base, result: parsed.data }
    : { ...base, status: "failed", error: UNREADABLE_RESULT_ERROR };
}

const keyParams = (k: JobKey) => [k.repo, k.pr, k.headSha, k.policyHash, k.coreVersion];
const KEY_WHERE = "repo = $1 and pr = $2 and head_sha = $3 and policy_hash = $4 and core_version = $5";

/** Runs `fn` in a transaction holding a per-user advisory lock, so limit checks and writes are atomic. */
function withUserLock<T>(db: Db, userId: number, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return withClient(db, (client) =>
    transaction(client, async () => {
      await client.query("select pg_advisory_xact_lock($1, $2)", [USER_LOCK_CLASS, userId]);
      return fn(client);
    }),
  );
}

async function insertOrGet(
  q: Queryable,
  key: JobKey,
  userId: number,
): Promise<{ job: Classification; created: boolean }> {
  const ins = await q.query<Row>(
    `insert into classifications (repo, pr, head_sha, policy_hash, core_version, status, created_by)
     values ($1, $2, $3, $4, $5, 'queued', $6) on conflict do nothing returning *`,
    [...keyParams(key), userId],
  );
  if (ins.rows[0]) return { job: toClassification(ins.rows[0]), created: true };
  const { rows } = await q.query<Row>(`select * from classifications where ${KEY_WHERE}`, keyParams(key));
  return { job: toClassification(rows[0]!), created: false };
}

async function countActive(q: Queryable, userId: number): Promise<number> {
  const { rows } = await q.query<{ n: string }>(
    "select count(*) as n from classifications where created_by = $1 and status in ('queued', 'running')",
    [userId],
  );
  return Number(rows[0]!.n);
}

/**
 * Queues a classification unless one with the same key exists, and refuses to create one when the user
 * already has `maxActive` queued or running.
 * The count and insert run under a per-user lock, so concurrent requests cannot exceed the limit.
 * An existing job with this key is returned even at the limit.
 * @returns The job and whether this call created it, or `"limit"` when the user is at the limit.
 */
export async function enqueueWithinLimit(
  db: Db,
  key: JobKey,
  userId: number,
  maxActive: number,
): Promise<{ job: Classification; created: boolean } | "limit"> {
  return withUserLock(db, userId, async (client) => {
    const { rows } = await client.query<Row>(`select * from classifications where ${KEY_WHERE}`, keyParams(key));
    if (rows[0]) return { job: toClassification(rows[0]), created: false };
    if ((await countActive(client, userId)) >= maxActive) return "limit";
    return insertOrGet(client, key, userId);
  });
}

/** Atomically moves the oldest queued job to running with a fresh claim token. Safe with many workers (SKIP LOCKED). */
export async function claimNext(db: Db): Promise<Classification | null> {
  const { rows } = await db.query<Row>(
    `update classifications
     set status = 'running', started_at = now(), attempts = attempts + 1, claim = nextval('classification_claims')
     where id = (select id from classifications where status = 'queued' order by created_at, id
                 for update skip locked limit 1)
     returning *`,
  );
  return rows[0] ? toClassification(rows[0]) : null;
}

const CLAIM_WHERE = "id = $1 and status = 'running' and claim = $2";

/**
 * Marks a running job done and stores its result.
 * @param claim The claim token the worker got from {@link claimNext}.
 * @returns False when the job is no longer held by that claim (re-claimed, requeued or re-run), so nothing was written.
 */
export async function finish(db: Db, id: number, claim: number, result: ClassificationResult): Promise<boolean> {
  const { rowCount } = await db.query(
    `update classifications set status = 'done', result = $3, error = null, finished_at = now() where ${CLAIM_WHERE}`,
    [id, claim, JSON.stringify(result)],
  );
  return Boolean(rowCount);
}

/**
 * Marks a running job failed.
 * @param claim The claim token the worker got from {@link claimNext}.
 * @param error Already redacted, short, safe to show users. Truncated to 2,000 characters.
 * @returns False when the job is no longer held by that claim, so nothing was written.
 */
export async function fail(db: Db, id: number, claim: number, error: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `update classifications set status = 'failed', error = $3, finished_at = now() where ${CLAIM_WHERE}`,
    [id, claim, error.slice(0, 2000)],
  );
  return Boolean(rowCount);
}

/**
 * Bumps `started_at` of a job the worker still holds, so {@link recoverStale} leaves a long healthy run alone.
 * @returns False when the job is no longer held by that claim.
 */
export async function heartbeat(db: Db, id: number, claim: number): Promise<boolean> {
  const { rowCount } = await db.query(`update classifications set started_at = now() where ${CLAIM_WHERE}`, [
    id,
    claim,
  ]);
  return Boolean(rowCount);
}

/**
 * Puts a job the worker still holds back in the queue without spending an attempt (graceful shutdown).
 * Any later write from the released run is rejected.
 * @returns False when the job is no longer held by that claim.
 */
export async function releaseClaim(db: Db, id: number, claim: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `update classifications set status = 'queued', attempts = greatest(attempts - 1, 0), claim = null, started_at = null
     where ${CLAIM_WHERE}`,
    [id, claim],
  );
  return Boolean(rowCount);
}

/**
 * Requeues jobs stuck in running (worker crash or deploy) once, then fails them.
 * Workers heartbeat while running, so only jobs whose worker went away go stale.
 * @returns How many jobs were requeued and how many failed.
 */
export async function recoverStale(db: Db): Promise<{ requeued: number; failed: number }> {
  const stale = `status = 'running' and started_at < now() - make_interval(mins => ${STALE_RUNNING_MINUTES})`;
  const requeued = await db.query(
    `update classifications set status = 'queued', claim = null where ${stale} and attempts < $1`,
    [MAX_ATTEMPTS],
  );
  const failed = await db.query(
    `update classifications set status = 'failed', error = 'Classification timed out', finished_at = now(), claim = null
     where ${stale} and attempts >= $1`,
    [MAX_ATTEMPTS],
  );
  return { requeued: requeued.rowCount ?? 0, failed: failed.rowCount ?? 0 };
}

/** Loads one classification by id, or null when unknown. */
export async function getClassification(db: Db, id: number): Promise<Classification | null> {
  const { rows } = await db.query<Row>("select * from classifications where id = $1", [id]);
  return rows[0] ? toClassification(rows[0]) : null;
}

/**
 * The exact match for this key, else the newest classification of the PR flagged stale.
 * @returns `stale` is true only when the classification is for an older head or policy.
 */
export async function currentFor(
  db: Db,
  key: JobKey,
): Promise<{ classification: Classification | null; stale: boolean }> {
  const exact = await db.query<Row>(`select * from classifications where ${KEY_WHERE}`, keyParams(key));
  if (exact.rows[0]) return { classification: toClassification(exact.rows[0]), stale: false };
  const { rows } = await db.query<Row>(
    "select * from classifications where repo = $1 and pr = $2 order by created_at desc, id desc limit 1",
    [key.repo, key.pr],
  );
  return rows[0] ? { classification: toClassification(rows[0]), stale: true } : { classification: null, stale: false };
}

/** Newest classification of each listed PR of one repo, keyed by PR number. */
export async function latestByPr(db: Db, repo: string, prs: number[]): Promise<Map<number, Classification>> {
  if (!prs.length) return new Map();
  const { rows } = await db.query<Row>(
    `select distinct on (pr) * from classifications where repo = $1 and pr = any($2::int[])
     order by pr, created_at desc, id desc`,
    [repo, prs],
  );
  return new Map(rows.map((r) => [r.pr, toClassification(r)]));
}

/**
 * Puts a finished classification back in the queue. The row is reused, so its feedback survives
 * (an unchanged diff keeps its hunk fingerprints). Active jobs are left alone, a `done` result must
 * be older than the cooldown, and a failed job can be retried at once. Runs under the per-user lock,
 * so the `maxActive` check cannot race with other requests by the same user.
 * @param maxActive Queued or running jobs the user may already have; only checked when the job would be requeued.
 * @returns `requeued`, `none` (no such key), `active` (already queued or running), `too_soon`
 * or `limit` (the user already has `maxActive` active jobs).
 */
export async function requeueForRerun(
  db: Db,
  key: JobKey,
  userId: number,
  maxActive = Infinity,
): Promise<"requeued" | "none" | "active" | "too_soon" | "limit"> {
  return withUserLock(db, userId, async (client) => {
    const { rows } = await client.query<Row & { ready: boolean | null }>(
      `select *, (status = 'failed' or finished_at < now() - make_interval(secs => ${RERUN_COOLDOWN_SECONDS})) as ready
       from classifications where ${KEY_WHERE} for update`,
      keyParams(key),
    );
    const row = rows[0];
    if (!row) return "none";
    if (row.status === "queued" || row.status === "running") return "active";
    if (!row.ready) return "too_soon";
    if ((await countActive(client, userId)) >= maxActive) return "limit";
    await client.query(
      `update classifications set status = 'queued', result = null, error = null, attempts = 0, claim = null,
         started_at = null, finished_at = null, created_by = $2, created_at = now()
       where id = $1`,
      [row.id, userId],
    );
    return "requeued";
  });
}
