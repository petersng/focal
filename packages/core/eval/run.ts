import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classify, createLlmClient, loadPolicy } from "../src/index.js";
import {
  baselinePath,
  buildBaseline,
  compareBaseline,
  parseBaseline,
  removedCases,
  type Baseline,
  type Drift,
} from "./baseline.js";
import { EvalUsageError, parseEvalArgs, type EvalArgs } from "./args.js";
import { loadCorpus } from "./corpus.js";
import {
  emptyConfusion,
  mergeConfusion,
  missedT1Rate,
  noiseCounts,
  noiseGate,
  noiseRate,
  scoreCase,
  t1Precision,
  t3CountGate,
} from "./metrics.js";

const describeDrift = (d: Drift) => {
  const tiers = d.from && d.to ? `T${d.from} -> T${d.to}` : d.to ? `new at T${d.to}` : `was T${d.from}`;
  const kind = d.dropKind ? ` (${d.dropKind})` : "";
  return `  ${d.case}: ${d.file}:${d.startLine} ${d.symbol ?? "(no symbol)"} ${tiers}${kind}`;
};

/** Runs `fn`, exiting with the usage exit code on an `EvalUsageError`. */
const orUsageExit = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof EvalUsageError)) throw err;
    console.error(err.message);
    process.exit(err.exitCode);
  }
};

const here = dirname(fileURLToPath(import.meta.url));
const args: EvalArgs = await orUsageExit(() => parseEvalArgs(process.argv.slice(2), here));
const threshold = args.maxMissedT1;
const cases = await orUsageExit(() => loadCorpus(args.corpusDir, args.case));
if (cases.length === 0) {
  console.error(`No eval cases found in ${args.corpusDir}`);
  process.exit(1);
}
let total = emptyConfusion();
let unmatchedCount = 0;
const perCase = [];

for (const c of cases) {
  const policy = loadPolicy(c.policyText);
  const llm = args.llm ? createLlmClient(policy.llm, process.env) : null;
  if (args.llm && !llm) throw new Error(`--llm set but no credentials for provider ${policy.llm.provider}`);
  const result = await classify({ diff: c.diff, headSha: "eval", prTitle: c.title, policy, readFile: c.readFile, llm });
  const { confusion, unmatched } = scoreCase(result.hunks, c.labels);
  total = mergeConfusion(total, confusion);
  unmatchedCount += unmatched.length;
  perCase.push({
    name: c.name,
    missedT1: confusion.missedT1,
    unmatched,
    degraded: result.degraded,
    hunks: result.hunks,
  });
  const status = confusion.missedT1 ? "MISSED T1" : unmatched.length ? "UNMATCHED" : "ok";
  console.log(`${status.padEnd(10)} ${c.name}`);
  for (const u of unmatched) console.log(`           unmatched label ${JSON.stringify(u)}`);
}

const rate = missedT1Rate(total);
console.log("\nexpected \\ actual   T1   T2   T3");
total.matrix.forEach((row, i) =>
  console.log(`T${i + 1}                ${row.map((v) => String(v).padStart(4)).join(" ")}`),
);
console.log(
  `\nmissed-T1 rate: ${(rate * 100).toFixed(1)}% (${total.missedT1}/${total.t1Total}), threshold ${(threshold * 100).toFixed(1)}%`,
);
const noise = noiseRate(total);
const { noisy, t3Total } = noiseCounts(total);
console.log(`noise rate: ${(noise * 100).toFixed(1)}% (${noisy}/${t3Total})`);
console.log(`T1 precision: ${(t1Precision(total) * 100).toFixed(1)}%`);

await mkdir(args.resultsDir, { recursive: true });
await writeFile(
  join(args.resultsDir, `${args.corpusName}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`),
  JSON.stringify({ llm: args.llm, total, rate, perCase }, null, 2),
);

const baselineFile = baselinePath(args.corpusDir, args.corpusName, here);
const baselineHunks = perCase.map((c) => ({ name: c.name, hunks: c.hunks }));
const ranCases = new Set(cases.map((c) => c.name));
const readBaseline = async () =>
  existsSync(baselineFile) ? parseBaseline(await readFile(baselineFile, "utf8"), baselineFile, args.corpusName) : null;

/** Prints tier drift against the baseline, T1 drops first, and returns how many T1 drops it found. */
const reportDrift = (baseline: Baseline): number => {
  const diff = compareBaseline(baseline, baselineHunks, ranCases);
  let drops = diff.t1Drops.length;
  console.log("\nTier changes vs baseline");
  const sections: [string, Drift[]][] = [
    ["T1 drops", diff.t1Drops],
    ["Changed", diff.changes],
    ["Added", diff.added],
    ["Removed", diff.removed],
  ];
  for (const [label, drifts] of sections) {
    if (drifts.length) console.log(`${label}:\n${drifts.map(describeDrift).join("\n")}`);
  }
  if (sections.every(([, drifts]) => drifts.length === 0)) console.log("  none");
  if (!args.case) {
    for (const r of removedCases(baseline, ranCases)) {
      console.log(`removed case: ${r.name} (${r.hunks} hunks${r.t1 ? `, ${r.t1} T1 dropped` : ""})`);
      drops += r.t1;
    }
  }
  return drops;
};

let t1Drops = 0;
let noiseFailed = false;
const baseline = await orUsageExit(readBaseline);
if (args.updateBaseline) {
  // A rules-only run always reports "llm" (no client); any other degradation means the result is unreliable.
  const degraded = perCase.filter((c) => c.degraded.some((d) => d !== "llm")).map((c) => c.name);
  const blockers = [
    ...(degraded.length > 0 ? [`degraded results: ${degraded.join(", ")}`] : []),
    ...(rate > threshold ? [`missed-T1 rate ${(rate * 100).toFixed(1)}% above threshold`] : []),
    ...(unmatchedCount > 0 ? [`${unmatchedCount} unmatched label${unmatchedCount === 1 ? "" : "s"}`] : []),
  ];
  if (blockers.length > 0) {
    console.error(`Refusing to write a baseline from a failing run: ${blockers.join("; ")}`);
    process.exit(1);
  }
  if (baseline) reportDrift(baseline);
  await mkdir(dirname(baselineFile), { recursive: true });
  await writeFile(
    baselineFile,
    `${JSON.stringify(buildBaseline(args.corpusName, baselineHunks, noise, t3Total), null, 2)}\n`,
  );
  console.log(`\nBaseline written to ${baselineFile}`);
} else if (baseline) {
  t1Drops = reportDrift(baseline);
  if (args.case) {
    console.log("\nnoise gate skipped for --case runs");
  } else {
    const gates = [noiseGate(noise, baseline.noiseRate, args.maxNoiseIncrease), t3CountGate(t3Total, baseline.t3Count)];
    console.log(`\n${gates.map((g) => g.message).join("\n")}`);
    noiseFailed = gates.some((g) => !g.pass);
  }
} else if (args.requireBaseline) {
  console.error(`Baseline required but missing: ${baselineFile}; run with --update-baseline`);
  process.exit(1);
} else {
  console.log(`\nNo baseline for ${args.corpusName}; run with --update-baseline`);
}

if (rate > threshold || unmatchedCount > 0 || t1Drops > 0 || noiseFailed) process.exit(1);
