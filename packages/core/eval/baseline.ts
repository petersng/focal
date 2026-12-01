import { join } from "node:path";
import { z } from "zod";
import { TierSchema, type HunkResult, type Tier } from "../src/types.js";
import { EvalUsageError } from "./args.js";

export interface BaselineEntry {
  file: string;
  symbol: string | null;
  startLine: number;
  tier: Tier;
}

/**
 * Snapshot of per-hunk tiers for a corpus. Holds no source text, but does hold file paths and symbol names,
 * so treat baselines of private corpora as sensitive.
 */
export interface Baseline {
  version: 1;
  corpus: string;
  /** Share of labeled T3 hunks classified T1 when the baseline was written. */
  noiseRate: number;
  /** Labeled T3 hunks when the baseline was written; absent in baselines that predate it. */
  t3Count?: number | undefined;
  /** Case name, then `fingerprint#n` (the nth hunk with that fingerprint, in hunk order), to its entry. */
  cases: Record<string, Record<string, BaselineEntry>>;
}

const BaselineSchema: z.ZodType<Baseline> = z.object({
  version: z.literal(1),
  corpus: z.string(),
  noiseRate: z.number().min(0).max(1),
  t3Count: z.number().int().nonnegative().optional(),
  cases: z.record(
    z.string(),
    z.record(
      z.string(),
      z.object({ file: z.string(), symbol: z.string().nullable(), startLine: z.number().int(), tier: TierSchema }),
    ),
  ),
});

/**
 * Parses and validates a baseline file.
 * @param text Raw file contents.
 * @param file Path of the file, used in error messages.
 * @param corpus Name of the corpus being run; the baseline must have been written for it.
 * @returns The validated baseline.
 * @throws EvalUsageError naming the file when it is not JSON, does not match the baseline shape, or is for another corpus.
 */
export function parseBaseline(text: string, file: string, corpus: string): Baseline {
  const fail = (reason: string) => new EvalUsageError(`Invalid baseline ${file}: ${reason}`);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw fail("not valid JSON");
  }
  const parsed = BaselineSchema.safeParse(json);
  if (!parsed.success)
    throw fail(parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  if (parsed.data.corpus !== corpus) throw fail(`written for corpus "${parsed.data.corpus}", expected "${corpus}"`);
  // Older baselines keyed each case by bare fingerprint, keeping one entry per fingerprint.
  const withOccurrence = (key: string) => (key.includes("#") ? key : `${key}#0`);
  const cases = Object.fromEntries(
    Object.entries(parsed.data.cases).map(([name, entries]) => [
      name,
      Object.fromEntries(Object.entries(entries).map(([key, e]) => [withOccurrence(key), e])),
    ]),
  );
  return { ...parsed.data, cases };
}

export interface Drift {
  case: string;
  file: string;
  symbol: string | null;
  startLine: number;
  from?: Tier;
  to?: Tier;
  /**
   * Set on T1 drops whose fingerprint disappeared: `replaced` when the nearest added hunk at the
   * same location is lower than T1, `missing` when no added hunk sits there.
   */
  dropKind?: "replaced" | "missing";
}

export interface BaselineDiff {
  /** Hunks that were T1 in the baseline and are now lower, replaced by a lower hunk or missing. These fail the eval. */
  t1Drops: Drift[];
  /** Other tier changes. */
  changes: Drift[];
  /** Fingerprints in the run but not in the baseline. */
  added: Drift[];
  /** Fingerprints in the baseline but not in the run, other than T1 drops. */
  removed: Drift[];
}

export interface CaseHunks {
  name: string;
  hunks: HunkResult[];
}

const entryOf = (h: HunkResult): BaselineEntry => ({
  file: h.file,
  symbol: h.symbol,
  startLine: h.startLine,
  tier: h.tier,
});

const locate = (caseName: string, e: BaselineEntry) => ({
  case: caseName,
  file: e.file,
  symbol: e.symbol,
  startLine: e.startLine,
});

/** Keys each hunk by `fingerprint#n`, n counting earlier hunks with the same fingerprint, so repeats stay distinct. */
const byOccurrence = (hunks: HunkResult[]): Record<string, BaselineEntry> => {
  const seen = new Map<string, number>();
  const entries: Record<string, BaselineEntry> = {};
  for (const h of hunks) {
    const n = seen.get(h.fingerprint) ?? 0;
    seen.set(h.fingerprint, n + 1);
    entries[`${h.fingerprint}#${n}`] = entryOf(h);
  }
  return entries;
};

/**
 * Builds a baseline from a run.
 * @param corpus Corpus name recorded in the file.
 * @param perCase Classified hunks per case.
 * @param noiseRate Noise rate of the run, kept so later runs can be compared against it.
 * @param t3Count Labeled T3 hunks in the run, kept so later runs can detect removed labels.
 * @returns The baseline, holding only file, symbol, start line and tier per fingerprint occurrence.
 */
export function buildBaseline(corpus: string, perCase: CaseHunks[], noiseRate: number, t3Count: number): Baseline {
  const cases: Baseline["cases"] = {};
  for (const c of perCase) cases[c.name] = byOccurrence(c.hunks);
  return { version: 1, corpus, noiseRate, t3Count, cases };
}

/**
 * Picks the added hunk that most likely replaced a removed one: same file and symbol (most severe first),
 * or for a symbol-less hunk, any hunk in the same file with the nearest start line.
 */
const replacementFor = (prev: BaselineEntry, added: BaselineEntry[]): BaselineEntry | undefined => {
  const distance = (e: BaselineEntry) => (prev.symbol === null ? Math.abs(e.startLine - prev.startLine) : 0);
  return added
    .filter((e) => e.file === prev.file && (prev.symbol === null || e.symbol === prev.symbol))
    .sort((a, b) => distance(a) - distance(b) || a.tier - b.tier)[0];
};

/**
 * Compares a run against a baseline by hunk fingerprint occurrence (`fingerprint#n`), so one of two identical
 * hunks disappearing is still detected.
 * A removed T1 hunk is paired with the added hunks of its case by location (see `replacementFor`); it counts
 * as a T1 drop when that replacement is lower than T1 or absent. Other added or removed hunks never fail.
 * @param baseline The committed baseline.
 * @param perCase Classified hunks per case from the current run.
 * @param ranCases Names of the cases actually run; baseline cases outside this set are not reported as removed.
 * @returns Drift grouped as T1 drops, other tier changes, added and removed hunks.
 */
export function compareBaseline(baseline: Baseline, perCase: CaseHunks[], ranCases: ReadonlySet<string>): BaselineDiff {
  const diff: BaselineDiff = { t1Drops: [], changes: [], added: [], removed: [] };
  for (const c of perCase.filter((c) => ranCases.has(c.name))) {
    const base = baseline.cases[c.name] ?? {};
    const current = byOccurrence(c.hunks);
    for (const [fp, now] of Object.entries(current)) {
      const prev = base[fp];
      if (!prev) {
        diff.added.push({ ...locate(c.name, now), to: now.tier });
      } else if (prev.tier !== now.tier) {
        const drift = { ...locate(c.name, prev), from: prev.tier, to: now.tier };
        (prev.tier === 1 ? diff.t1Drops : diff.changes).push(drift);
      }
    }
    const added = Object.entries(current)
      .filter(([fp]) => !(fp in base))
      .map(([, e]) => e);
    for (const [fp, prev] of Object.entries(base)) {
      if (fp in current) continue;
      const drift = { ...locate(c.name, prev), from: prev.tier };
      if (prev.tier !== 1) {
        diff.removed.push(drift);
        continue;
      }
      const next = replacementFor(prev, added);
      if (!next) diff.t1Drops.push({ ...drift, dropKind: "missing" });
      else if (next.tier !== 1) diff.t1Drops.push({ ...drift, to: next.tier, dropKind: "replaced" });
      else diff.removed.push(drift);
    }
  }
  return diff;
}

/**
 * Baseline cases that are absent from a full run (deleted or renamed corpus cases).
 * A removed case holding T1 hunks is a T1 drop and fails a full run.
 * @param baseline The committed baseline.
 * @param ranCases Names of the cases in the run.
 * @returns Each missing case with its baseline hunk count and how many of those were T1.
 */
export function removedCases(
  baseline: Baseline,
  ranCases: ReadonlySet<string>,
): { name: string; hunks: number; t1: number }[] {
  return Object.entries(baseline.cases)
    .filter(([name]) => !ranCases.has(name))
    .map(([name, hunks]) => {
      const entries = Object.values(hunks);
      return { name, hunks: entries.length, t1: entries.filter((e) => e.tier === 1).length };
    });
}

/**
 * Where a corpus baseline lives. The public corpus is committed under `eval/baselines`;
 * any other corpus keeps `baseline.json` inside its own directory. Inside the repo,
 * `eval/corpus*` baselines are git-ignored because they name private file paths and symbols.
 * @param corpusDir Absolute corpus directory.
 * @param corpusName Corpus directory basename.
 * @param evalDir Absolute path of `packages/core/eval`.
 * @returns Absolute path of the baseline file.
 */
export function baselinePath(corpusDir: string, corpusName: string, evalDir: string): string {
  return corpusDir === join(evalDir, "corpus")
    ? join(evalDir, "baselines", `${corpusName}.json`)
    : join(corpusDir, "baseline.json");
}
