import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Baseline } from "../eval/baseline.js";

const pkgDir = join(import.meta.dirname, "..");
const caseName = "rename-variable";
let tmp: string;
let corpus: string;
let results: string;

const copyCase = (name: string) => cpSync(join(pkgDir, "eval/corpus", name), join(corpus, name), { recursive: true });

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "focal-eval-"));
  corpus = join(tmp, "cases");
  results = join(tmp, "results");
  copyCase(caseName);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const runEval = (...args: string[]) =>
  spawnSync("node", ["--import", "tsx/esm", "eval/run.ts", "--corpus", corpus, "--results-dir", results, ...args], {
    cwd: pkgDir,
    encoding: "utf8",
  });

const baselineFile = () => join(corpus, "baseline.json");

/** Rewrites a file in a copied case. */
const edit = (caseDir: string, file: string, fn: (text: string) => string) => {
  const path = join(corpus, caseDir, file);
  writeFileSync(path, fn(readFileSync(path, "utf8")));
};

describe("eval runner", () => {
  it("writes results into --results-dir", () => {
    expect(runEval().status).toBe(0);
    expect(readdirSync(results)).toEqual([expect.stringMatching(/^cases-.*\.json$/)]);
  });

  it("fails with --require-baseline when the baseline is missing", () => {
    const r = runEval("--require-baseline");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`Baseline required but missing: ${baselineFile()}; run with --update-baseline`);
  });

  it("tolerates a missing baseline without --require-baseline", () => {
    const r = runEval();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("No baseline for");
  });

  it("reports baseline cases that did not run as removed on a full run, without failing", () => {
    expect(runEval("--update-baseline").status).toBe(0);
    const baseline = JSON.parse(readFileSync(baselineFile(), "utf8")) as Baseline;
    baseline.cases.ghost = { "fp1#0": { file: "a.ts", symbol: "f", startLine: 1, tier: 3 } };
    writeFileSync(baselineFile(), JSON.stringify(baseline));
    const r = runEval("--require-baseline");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("removed case: ghost (1 hunks)");
  });

  it("skips the noise gate for --case runs", () => {
    expect(runEval("--update-baseline").status).toBe(0);
    const r = runEval("--case", caseName);
    expect(r.stdout).toContain("noise gate skipped for --case runs");
    expect(r.stdout).not.toContain("removed case:");
  });

  it("fails when an unlabeled T1 hunk's fingerprint changes and its replacement is lower", () => {
    copyCase("pii-csv-export");
    expect(runEval("--update-baseline").status).toBe(0);
    edit("pii-csv-export", "diff.patch", (t) => t.replaceAll("ssn", "socialNo"));
    edit("pii-csv-export", "expected.json", (t) => JSON.stringify({ ...JSON.parse(t), hunks: [] }));
    const r = runEval("--require-baseline");
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(
      /T1 drops:\n {2}pii-csv-export: src\/admin\/export.ts:3 exportUsers T1 -> T\d \(replaced\)/,
    );
  });

  it("fails a full run when a baseline case holding T1 hunks was removed", () => {
    copyCase("pii-csv-export");
    expect(runEval("--update-baseline").status).toBe(0);
    rmSync(join(corpus, "pii-csv-export"), { recursive: true });
    const r = runEval("--require-baseline");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("removed case: pii-csv-export (1 hunks, 1 T1 dropped)");
  });

  it("fails on an empty corpus", () => {
    rmSync(join(corpus, caseName), { recursive: true });
    const r = runEval();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`No eval cases found in ${corpus}`);
  });

  it.each([
    ["an unmatched label", { file: "missing.ts", line: 1, tier: 3 }, "1 unmatched label"],
    ["a missed-T1 rate above the threshold", { file: "src/cart.ts", symbol: "cartTotal", tier: 1 }, "missed-T1 rate"],
  ])("refuses --update-baseline with %s", (_, label, reason) => {
    edit(caseName, "expected.json", (t) => JSON.stringify({ ...JSON.parse(t), hunks: [label] }));
    const r = runEval("--update-baseline");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Refusing to write a baseline");
    expect(r.stderr).toContain(reason);
    expect(existsSync(baselineFile())).toBe(false);
  });

  it("prints the diff against the old baseline, T1 drops first, before overwriting it", () => {
    expect(runEval("--update-baseline").status).toBe(0);
    const baseline = JSON.parse(readFileSync(baselineFile(), "utf8")) as Baseline;
    for (const e of Object.values(baseline.cases[caseName]!)) e.tier = 1;
    writeFileSync(baselineFile(), JSON.stringify(baseline));
    const r = runEval("--update-baseline");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(
      /Tier changes vs baseline\nT1 drops:\n {2}rename-variable: .* T1 -> T3\n[\s\S]*Baseline written to/,
    );
  });

  it("fails when a baseline T1 hunk is now classified lower", () => {
    expect(runEval("--update-baseline").status).toBe(0);
    const baseline = JSON.parse(readFileSync(baselineFile(), "utf8")) as Baseline;
    for (const e of Object.values(baseline.cases[caseName]!)) e.tier = 1;
    writeFileSync(baselineFile(), JSON.stringify(baseline));
    const r = runEval("--require-baseline");
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/T1 drops:\n {2}rename-variable: src\/cart.ts:\d+ cartTotal T1 -> T3\n/);
  });

  it("fails when the noise rate grows past the allowed increase", () => {
    copyCase("pii-csv-export");
    expect(runEval("--update-baseline").status).toBe(0);
    edit("pii-csv-export", "expected.json", (t) => {
      const expected = JSON.parse(t) as { hunks: { tier: number }[] };
      return JSON.stringify({ ...expected, hunks: expected.hunks.map((l) => ({ ...l, tier: 3 })) });
    });
    const r = runEval("--require-baseline", "--max-noise-increase", "0");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("noise rate 50.0% exceeds baseline 0.0% + 0.0% allowed");
    expect(r.stdout).not.toContain("T1 drops:");
  });

  it("fails when labeled T3 hunks were removed since the baseline", () => {
    expect(runEval("--update-baseline").status).toBe(0);
    edit(caseName, "expected.json", (t) => JSON.stringify({ ...JSON.parse(t), hunks: [] }));
    const r = runEval("--require-baseline");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("0 labeled T3 hunks, baseline has 1");
  });

  it("accepts a baseline written before t3Count and occurrence keys existed", () => {
    expect(runEval("--update-baseline").status).toBe(0);
    const { t3Count: _, cases, ...rest } = JSON.parse(readFileSync(baselineFile(), "utf8")) as Baseline;
    const legacy = Object.fromEntries(
      Object.entries(cases).map(([name, entries]) => [
        name,
        Object.fromEntries(Object.entries(entries).map(([key, e]) => [key.replace(/#0$/, ""), e])),
      ]),
    );
    writeFileSync(baselineFile(), JSON.stringify({ ...rest, cases: legacy }));
    const r = runEval("--require-baseline");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Tier changes vs baseline\n  none");
  });

  it("exits 2 for a --case that matches no case", () => {
    const r = runEval("--case", "nope");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('no case named "nope"');
  });

  it("exits 2 naming the file for a malformed baseline", () => {
    writeFileSync(baselineFile(), JSON.stringify({ version: 1, corpus: "cases", noiseRate: 0 }));
    const r = runEval("--require-baseline");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`Invalid baseline ${baselineFile()}`);
  });

  it("exits 2 with a one-line message for an unknown flag", () => {
    const r = runEval("--nope");
    expect(r.status).toBe(2);
    expect(r.stderr.trim().split("\n")).toEqual([expect.stringContaining("Unknown option '--nope'")]);
  });
});
