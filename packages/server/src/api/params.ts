import type { ClassificationResult } from "@focal-review/core";
import { OWNER_PATTERN, REPO_PATTERN } from "@focal-review/github";
import type { Classification } from "../store/classifications.js";
import type { ClassificationView, TierCounts } from "./schema.js";

const MAX_INT32 = 2_147_483_647;

/**
 * Parses a positive integer path parameter, such as a PR number or a classification id.
 * @param max Largest accepted value; defaults to the int32 maximum (a Postgres `int`).
 * @returns The number, or null when malformed or above `max`.
 */
export function parsePositiveInt(raw: string, max = MAX_INT32): number | null {
  if (!/^[1-9]\d{0,15}$/.test(raw)) return null;
  const n = Number(raw);
  return n <= max ? n : null;
}

/** True for a well-formed owner and repo pair. */
export const validRepo = (owner: string, repo: string) =>
  OWNER_PATTERN.test(owner) && REPO_PATTERN.test(`${owner}/${repo}`);

/** Counts hunks per tier. */
export function countTiers(r: ClassificationResult): TierCounts {
  const counts = { t1: 0, t2: 0, t3: 0 };
  for (const h of r.hunks) counts[`t${h.tier}`]++;
  return counts;
}

/** Converts a stored classification to its API shape. */
export function toView(c: Classification, stale: boolean): ClassificationView {
  return {
    id: c.id,
    status: c.status,
    stale,
    counts: c.result ? countTiers(c.result) : null,
    error: c.error,
    headSha: c.headSha,
    policyHash: c.policyHash,
    coreVersion: c.coreVersion,
    result: c.result,
    finishedAt: c.finishedAt?.toISOString() ?? null,
  };
}
