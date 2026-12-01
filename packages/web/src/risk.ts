import type { HunkResult } from "@focal-review/core";

/** A hunk's risk score from 0 to 100, with the parts that add up to it. */
export interface Risk {
  score: number;
  parts: string[];
}

const TIER_POINTS = { 1: 50, 2: 20, 3: 0 } as const;
const SEVERITY_POINTS = { concern: 15, warning: 8, info: 2 } as const;

/**
 * Scores how risky a classified hunk is, to rank hunks within a tier. The tier sets the base, then model
 * comments, analyzer signals and added complexity add capped points. Computed from the stored result,
 * so old classifications score without a re-run.
 */
export function riskOf(hunk: HunkResult): Risk {
  const parts: string[] = [];
  const add = (points: number, label: string) => {
    if (points > 0) parts.push(`+${points} ${label}`);
    return points;
  };
  let score = add(TIER_POINTS[hunk.tier], `tier ${hunk.tier}`);
  const comments = hunk.agentComments.reduce((n, c) => n + SEVERITY_POINTS[c.severity], 0);
  score += add(Math.min(30, comments), "review comments");
  const kinds = new Set(hunk.signals.map((s) => s.kind));
  score += add(Math.min(24, kinds.size * 8), [...kinds].join(", ").replace(/_/g, " "));
  const c = hunk.complexity;
  if (c) {
    score += add(Math.min(10, c.addedBranches), "added branches");
    score += add(c.cyclomatic >= 15 ? 5 : 0, `cyclomatic ${c.cyclomatic}`);
  }
  return { score: Math.min(100, score), parts };
}

/** Hunks from most to least risky; ties keep file and line order. */
export function byRisk(hunks: HunkResult[]): Array<{ hunk: HunkResult; risk: Risk }> {
  return hunks
    .map((hunk) => ({ hunk, risk: riskOf(hunk) }))
    .sort(
      (a, b) =>
        b.risk.score - a.risk.score || a.hunk.file.localeCompare(b.hunk.file) || a.hunk.startLine - b.hunk.startLine,
    );
}
