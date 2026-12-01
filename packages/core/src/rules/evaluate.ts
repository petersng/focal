import picomatch from "picomatch";
import type { Policy, TierRule } from "../policy/load.js";
import type { RawHunk } from "../split/split.js";
import { SIGNAL_LABELS, type Reason, type Signal, type Tier } from "../types.js";

const rule = (detail: string): Reason => ({ source: "rule", detail });

function matchTier(hunk: RawHunk, signals: Signal[], tier: Tier, r: TierRule | undefined): Reason[] {
  if (!r) return [];
  const reasons: Reason[] = [];
  for (const kind of new Set(signals.map((s) => s.kind))) {
    if (r.signals.includes(kind)) reasons.push(rule(SIGNAL_LABELS[kind]));
  }
  const c = hunk.complexity;
  if (c && c.addedBranches + c.removedBranches > 0) {
    const noun = (n: number) => `${n} ${n === 1 ? "branch" : "branches"}`;
    const changes =
      c.removedBranches === 0
        ? `Adds ${noun(c.addedBranches)}`
        : `Changes ${noun(c.addedBranches + c.removedBranches)} (${c.addedBranches} added, ${c.removedBranches} removed)`;
    if (r.complexity?.cyclomatic_gt !== undefined && c.cyclomatic > r.complexity.cyclomatic_gt) {
      reasons.push(
        rule(`${changes} in a complex function (complexity ${c.cyclomatic}, limit ${r.complexity.cyclomatic_gt})`),
      );
    }
    if (r.complexity?.nesting_gt !== undefined && c.nesting > r.complexity.nesting_gt) {
      reasons.push(rule(`${changes} in deeply nested code (${c.nesting} levels, limit ${r.complexity.nesting_gt})`));
    }
  }
  return reasons;
}

/** A `!` glob excludes; `!(...)` is an extglob, not an exclude. */
const isExclude = (g: string) => g.startsWith("!") && !g.startsWith("!(");
const matches = (g: string, file: string) => picomatch(g, { dot: true })(file);

/** The tier's include globs that match the file, or none when one of its `!` globs matches it. */
function matchingPaths(hunk: RawHunk, r: TierRule | undefined): string[] {
  const globs = r?.paths ?? [];
  if (globs.some((g) => isExclude(g) && matches(g.slice(1), hunk.file))) return [];
  return globs.filter((g) => !isExclude(g) && matches(g, hunk.file));
}

/**
 * Path rules tier a hunk only when it changes code. A comment-only hunk skips T1 and T2 paths; an import-only hunk
 * treats T1 paths as T2, since a swapped import can still change behaviour.
 */
function pathReasons(hunk: RawHunk, tier: 1 | 2, policy: Policy): Reason[] {
  const plain = matchingPaths(hunk, policy.tiers[tier]).map((g) => rule(`File is in a tier ${tier} area ("${g}")`));
  if (hunk.trivia === "comment") return [];
  if (hunk.trivia !== "import") return plain;
  if (tier === 1) return [];
  const capped = matchingPaths(hunk, policy.tiers[1]).map((g) =>
    rule(`File is in a tier 1 area ("${g}"), but only imports changed`),
  );
  return [...capped, ...plain];
}

/**
 * Deterministic tier floor for a hunk. T1 and T2 rules are checked before T3, so a T3 path can never lower a match.
 * Signals and complexity apply to every hunk; T1/T2 paths only to code changes (see `pathReasons`).
 * Without a T1/T2 match, a T3 path match gives tier 3; otherwise the floor is `default_tier`.
 * @param hunk Hunk with its file path and complexity.
 * @param signals Analyzer signals found in the hunk.
 * @param policy Effective policy from `.focal.yml`.
 * @returns The floor tier and the rule reasons at that tier.
 */
export function evaluateRules(hunk: RawHunk, signals: Signal[], policy: Policy): { floor: Tier; reasons: Reason[] } {
  for (const tier of [1, 2] as const) {
    const reasons = [...matchTier(hunk, signals, tier, policy.tiers[tier]), ...pathReasons(hunk, tier, policy)];
    if (reasons.length) return { floor: tier, reasons };
  }
  const t3 = matchingPaths(hunk, policy.tiers[3]);
  return {
    floor: t3.length ? 3 : policy.default_tier,
    reasons: t3.map((g) => rule(`File is in a tier 3 area ("${g}")`)),
  };
}
