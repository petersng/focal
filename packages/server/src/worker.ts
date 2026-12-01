import { classify, CORE_VERSION, createLlmClient, PolicyError, policyHash } from "@focal-review/core";
import { preparePr, redact, statusOf } from "@focal-review/github";
import type { Config } from "./config.js";
import { isConnectionError, type Db } from "./db.js";
import { DiffTooLargeError, type GitHubApi } from "./github/types.js";
import { logError } from "./log.js";
import { splitRepoKey } from "./repo-key.js";
import {
  claimNext,
  fail,
  finish,
  getClassification,
  heartbeat,
  recoverStale,
  releaseClaim,
  type Classification,
} from "./store/classifications.js";

export interface WorkerDeps {
  db: Db;
  github: Pick<GitHubApi, "forRepo">;
  config: Pick<Config, "llmEnv" | "secrets">;
  createLlm?: typeof createLlmClient;
  classifyImpl?: typeof classify;
  /** Jobs run at once in this process (default 2). */
  concurrency?: number;
  /** Queue poll interval in ms (default 1000). */
  pollMs?: number;
  /** How often a running job refreshes its `started_at` in ms (default 60s). */
  heartbeatMs?: number;
  /** How long `stop()` waits for running jobs before requeueing them, in ms (default 20s). */
  stopGraceMs?: number;
  /** Longest a job may run before it fails as timed out, in ms (default 15 minutes). */
  maxJobMs?: number;
}

const MAX_ERROR_CHARS = 500;

/** A failure whose message is safe and useful to show users. */
class JobError extends Error {}

/**
 * Classifies one claimed job and records `done` or `failed`. Never throws.
 * The job only runs if the PR head, base policy and core version still match its key,
 * so a stored result always describes exactly the key it is filed under.
 */
export async function runJob(deps: WorkerDeps, job: Classification): Promise<void> {
  const claim = job.claim!;
  // Aborted on the deadline or when another run takes the job, so abandoned work stops spending LLM tokens.
  const controller = new AbortController();
  const { signal } = controller;
  const aborted = new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true }),
  );
  const beat = setInterval(() => {
    heartbeat(deps.db, job.id, claim).then(
      (held) => held || controller.abort(new JobError("Another run took over this job")),
      (e: unknown) => logError(deps.config, e, `heartbeat job ${job.id}`),
    );
  }, deps.heartbeatMs ?? 60_000);
  const deadline = setTimeout(
    () => controller.abort(new JobError("Classification timed out")),
    deps.maxJobMs ?? 15 * 60_000,
  );
  try {
    // Raced too, since GitHub client setup and custom classifiers may ignore the signal.
    const result = await Promise.race([classifyJob(deps, job, signal), aborted]);
    const saved = await finish(deps.db, job.id, claim, result).catch(async (err: unknown) => {
      // One retry on a dropped connection, so a finished classification is not thrown away for a blip.
      if (!isConnectionError(err)) throw err;
      if (await finish(deps.db, job.id, claim, result)) return true;
      // The first attempt may have committed before its reply was lost.
      const row = await getClassification(deps.db, job.id);
      return row?.status === "done" && row.claim === claim;
    });
    if (!saved) logDropped(deps, job);
  } catch (err) {
    const error = redact(messageFor(err), deps.config.secrets).slice(0, MAX_ERROR_CHARS);
    try {
      if (!(await fail(deps.db, job.id, claim, error))) logDropped(deps, job);
    } catch (e) {
      logError(deps.config, e, `fail job ${job.id}`);
    }
    if (!(err instanceof JobError || err instanceof PolicyError || err instanceof DiffTooLargeError))
      logError(deps.config, err, `job ${job.id}`);
  } finally {
    clearInterval(beat);
    clearTimeout(deadline);
  }
}

async function classifyJob(deps: WorkerDeps, job: Classification, signal: AbortSignal) {
  if (job.coreVersion !== CORE_VERSION)
    throw new JobError("Focal was updated after this was queued. Classify it again.");
  const [owner, name] = splitRepoKey(job.repo);
  const source = await deps.github.forRepo(owner, name);
  const prepared = await preparePr(source, owner, name, job.pr, { signal });
  if (prepared.pr.headSha !== job.headSha || policyHash(prepared.policy) !== job.policyHash) {
    throw new JobError("This PR changed after it was queued. Classify it again.");
  }
  const llm = (deps.createLlm ?? createLlmClient)(prepared.policy.llm, deps.config.llmEnv);
  return (deps.classifyImpl ?? classify)({
    diff: prepared.diff,
    headSha: prepared.pr.headSha,
    prTitle: prepared.pr.title,
    policy: prepared.policy,
    readFile: (path) => prepared.readFile(path),
    findFiles: (glob) => prepared.findFiles(glob),
    llm,
    signal,
  });
}

function logDropped(deps: WorkerDeps, job: Classification): void {
  logError(deps.config, `job ${job.id} is no longer held by claim ${job.claim}; dropped its result`, "late write");
}

function messageFor(err: unknown): string {
  if (err instanceof JobError || err instanceof PolicyError) return err.message;
  if (err instanceof DiffTooLargeError) return "This PR's diff is too large to classify";
  const status = statusOf(err);
  if (status === 404 || status === 403) return "PR not found, or the Focal app cannot read this repository";
  return "Classification failed";
}

/**
 * Polls the queue, recovers stale jobs and runs up to `concurrency` jobs at once.
 * @returns `stop()`, which stops polling and waits up to `stopGraceMs` for running jobs, then requeues
 * the ones still running so a forced kill does not leave them stuck or spend an attempt.
 */
export function startWorker(deps: WorkerDeps): { stop(): Promise<void> } {
  const limit = deps.concurrency ?? 2;
  const active = new Map<Promise<void>, Classification>();
  let stopped = false;
  let polling: Promise<void> | null = null;

  const poll = async () => {
    try {
      await recoverStale(deps.db);
      while (!stopped && active.size < limit) {
        const job = await claimNext(deps.db);
        if (!job) break;
        const run = runJob(deps, job).finally(() => active.delete(run));
        active.set(run, job);
      }
    } catch (err) {
      logError(deps.config, err, "worker tick");
    }
  };

  const tick = () => {
    if (polling || stopped) return;
    polling = poll().finally(() => (polling = null));
  };

  const timer = setInterval(tick, deps.pollMs ?? 1000);
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      let grace: NodeJS.Timeout | undefined;
      const timedOut = new Promise<true>((resolve) => (grace = setTimeout(resolve, deps.stopGraceMs ?? 20_000, true)));
      const drained = (async () => {
        await polling;
        await Promise.all(active.keys());
        return false;
      })();
      const hung = await Promise.race([drained, timedOut]);
      clearTimeout(grace);
      if (!hung) return;
      await Promise.all(
        [...active.values()].map((job) =>
          releaseClaim(deps.db, job.id, job.claim!).catch((e: unknown) =>
            logError(deps.config, e, `requeue job ${job.id}`),
          ),
        ),
      );
    },
  };
}
