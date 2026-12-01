import type { Db } from "../src/db.js";
import { enqueueWithinLimit, type Classification, type JobKey } from "../src/store/classifications.js";

/** Queues a job with no per-user limit. */
export async function enqueue(db: Db, key: JobKey, userId: number): Promise<{ job: Classification; created: boolean }> {
  const queued = await enqueueWithinLimit(db, key, userId, Infinity);
  if (queued === "limit") throw new Error("unreachable: no limit");
  return queued;
}
