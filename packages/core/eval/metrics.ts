import type { HunkResult, Tier } from "../src/types.js";

export interface Label {
  file: string;
  symbol?: string;
  line?: number;
  tier: Tier;
}

export interface Confusion {
  /** matrix[expected - 1][actual - 1] */
  matrix: number[][];
  total: number;
  /** Expected T1, classified T2 or T3. */
  missedT1: number;
  t1Total: number;
}

/** A zeroed confusion matrix. */
export const emptyConfusion = (): Confusion => ({
  matrix: [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ],
  total: 0,
  missedT1: 0,
  t1Total: 0,
});

const matches = (h: HunkResult, l: Label) =>
  h.file === l.file &&
  ((l.symbol !== undefined && h.symbol === l.symbol) ||
    (l.line !== undefined && h.startLine <= l.line && l.line <= h.endLine));

/**
 * Scores one corpus case. A label is checked against every hunk it matches and counts once, at its worst match:
 * the least severe tier for a T1 label (any demoted hunk is a miss), the most severe otherwise (any T1 hunk is noise).
 * Unmatched labels usually mean the splitter changed; they fail the run.
 * @param results Classified hunks of the case.
 * @param labels Expected tiers of the case.
 * @returns The case's confusion counts and the labels that matched no hunk.
 */
export function scoreCase(results: HunkResult[], labels: Label[]): { confusion: Confusion; unmatched: Label[] } {
  const confusion = emptyConfusion();
  const unmatched: Label[] = [];
  for (const label of labels) {
    const tiers = results.filter((h) => matches(h, label)).map((h) => h.tier);
    if (tiers.length === 0) {
      unmatched.push(label);
      continue;
    }
    const tier = label.tier === 1 ? Math.max(...tiers) : Math.min(...tiers);
    confusion.matrix[label.tier - 1]![tier - 1]!++;
    confusion.total++;
    if (label.tier === 1) {
      confusion.t1Total++;
      if (tier !== 1) confusion.missedT1++;
    }
  }
  return { confusion, unmatched };
}

/** Sums two confusion results. */
export function mergeConfusion(a: Confusion, b: Confusion): Confusion {
  return {
    matrix: a.matrix.map((row, i) => row.map((v, j) => v + b.matrix[i]![j]!)),
    total: a.total + b.total,
    missedT1: a.missedT1 + b.missedT1,
    t1Total: a.t1Total + b.t1Total,
  };
}

/** Share of true T1 hunks classified below T1. The headline safety metric. */
export function missedT1Rate(c: Confusion): number {
  return c.t1Total === 0 ? 0 : c.missedT1 / c.t1Total;
}

const pct = (r: number) => `${(r * 100).toFixed(1)}%`;

/**
 * Labeled T3 hunks classified T1 (`noisy`) and all labeled T3 hunks (`t3Total`).
 * @param c Confusion counts of a run.
 */
export function noiseCounts(c: Confusion): { noisy: number; t3Total: number } {
  const t3 = c.matrix[2]!;
  return { noisy: t3[0]!, t3Total: t3.reduce((a, b) => a + b, 0) };
}

/** Share of labeled T3 hunks classified T1. The headline noise metric. */
export function noiseRate(c: Confusion): number {
  const { noisy, t3Total } = noiseCounts(c);
  return t3Total === 0 ? 0 : noisy / t3Total;
}

/** Share of hunks classified T1 that are labeled T1. 1 when nothing is classified T1. */
export function t1Precision(c: Confusion): number {
  const classifiedT1 = c.matrix.reduce((sum, row) => sum + row[0]!, 0);
  return classifiedT1 === 0 ? 1 : c.matrix[0]![0]! / classifiedT1;
}

/**
 * Decides whether noise has grown past what the baseline allows.
 * @param current Noise rate of this run.
 * @param baseline Noise rate stored in the baseline.
 * @param maxIncrease Allowed increase over the baseline rate.
 * @returns Whether the gate passes, with a message naming both rates.
 */
export function noiseGate(current: number, baseline: number, maxIncrease: number): { pass: boolean; message: string } {
  const pass = current <= baseline + maxIncrease;
  return {
    pass,
    message: `noise rate ${pct(current)} ${pass ? "within" : "exceeds"} baseline ${pct(baseline)} + ${pct(maxIncrease)} allowed`,
  };
}

/**
 * Detects labeled T3 hunks removed since the baseline, which would hide noise from the noise gate.
 * @param current Labeled T3 hunks in this run.
 * @param baseline Labeled T3 hunks stored in the baseline; undefined for baselines that predate the count.
 * @returns Whether the gate passes, with a message naming both counts.
 */
export function t3CountGate(current: number, baseline: number | undefined): { pass: boolean; message: string } {
  if (baseline === undefined) return { pass: true, message: "labeled T3 count not in baseline; skipped" };
  const pass = current >= baseline;
  return {
    pass,
    message: `${current} labeled T3 hunks, baseline has ${baseline}${pass ? "" : "; T3 labels were removed (run --update-baseline if intended)"}`,
  };
}
