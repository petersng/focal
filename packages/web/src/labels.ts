import type { AgentComment, HunkResult, Reason } from "@focal-review/core";

/** Short badge for where a reason came from. */
export const sourceLabel = (source: Reason["source"]): string =>
  source === "rule" ? "Rule" : source === "llm" ? "AI" : "Scan";

/** Plain name for an AI review comment's severity. */
export const SEVERITY_LABELS: Record<AgentComment["severity"], string> = {
  concern: "Problem",
  warning: "Worth checking",
  info: "FYI",
};

/**
 * The one reason that best says why a hunk needs review: the AI's explanation when it gave one,
 * else the first rule or scan reason. Null for tier 3, which needs no case made.
 */
export function whyReview(hunk: HunkResult): Reason | null {
  if (hunk.tier === 3) return null;
  return hunk.reasons.find((r) => r.source === "llm") ?? hunk.reasons[0] ?? null;
}
