import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EvalUsageError, parseEvalArgs } from "../eval/args.js";
import { loadCorpus } from "../eval/corpus.js";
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
  type Confusion,
} from "../eval/metrics.js";
import type { HunkResult } from "../src/types.js";

const h = (file: string, symbol: string | null, startLine: number, endLine: number, tier: 1 | 2 | 3): HunkResult => ({
  fingerprint: `${file}:${startLine}`,
  file,
  startLine,
  endLine,
  symbol,
  parser: "tree-sitter",
  tier,
  reasons: [],
  signals: [],
  complexity: null,
  agentComments: [],
  explanations: [],
});

describe("scoreCase", () => {
  it("matches by symbol or line and counts missed T1", () => {
    const results = [h("a.ts", "f", 1, 5, 3), h("b.ts", null, 10, 12, 1)];
    const { confusion, unmatched } = scoreCase(results, [
      { file: "a.ts", symbol: "f", tier: 1 },
      { file: "b.ts", line: 11, tier: 1 },
      { file: "c.ts", line: 1, tier: 2 },
    ]);
    expect(confusion.matrix[0]).toEqual([1, 0, 1]);
    expect(confusion).toMatchObject({ total: 2, missedT1: 1, t1Total: 2 });
    expect(unmatched).toEqual([{ file: "c.ts", line: 1, tier: 2 }]);
    expect(missedT1Rate(confusion)).toBe(0.5);
  });

  it("counts T1 labelled as T2 as missed", () => {
    const { confusion } = scoreCase([h("a.ts", "f", 1, 2, 2)], [{ file: "a.ts", symbol: "f", tier: 1 }]);
    expect(confusion.missedT1).toBe(1);
  });

  it("counts a T1 label as missed when any matching hunk is below T1", () => {
    const results = [h("a.ts", "f", 1, 5, 1), h("a.ts", "f", 8, 9, 3)];
    const { confusion } = scoreCase(results, [{ file: "a.ts", symbol: "f", tier: 1 }]);
    expect(confusion).toMatchObject({ total: 1, missedT1: 1, t1Total: 1 });
    expect(confusion.matrix[0]).toEqual([0, 0, 1]);
  });

  it("counts a T3 label as noise when any matching hunk is T1", () => {
    const results = [h("a.ts", null, 1, 5, 3), h("a.ts", null, 4, 9, 1)];
    const { confusion } = scoreCase(results, [{ file: "a.ts", line: 4, tier: 3 }]);
    expect(confusion.matrix[2]).toEqual([1, 0, 0]);
    expect(noiseRate(confusion)).toBe(1);
  });
});

describe("mergeConfusion", () => {
  it("adds matrices and counters", () => {
    const a = scoreCase([h("a.ts", "f", 1, 2, 1)], [{ file: "a.ts", symbol: "f", tier: 1 }]).confusion;
    const m = mergeConfusion(a, a);
    expect(m.matrix[0]![0]).toBe(2);
    expect(m.t1Total).toBe(2);
    expect(missedT1Rate(m)).toBe(0);
  });
});

const confusion = (matrix: number[][]): Confusion => ({ ...emptyConfusion(), matrix });

describe("noiseRate", () => {
  it("is labeled T3 classified T1 over labeled T3", () => {
    expect(
      noiseRate(
        confusion([
          [0, 0, 0],
          [0, 0, 0],
          [3, 1, 4],
        ]),
      ),
    ).toBe(0.375);
  });
  it("is 0 when there are no labeled T3 hunks", () => {
    expect(noiseRate(emptyConfusion())).toBe(0);
  });
});

describe("noiseCounts", () => {
  it("counts labeled T3 hunks classified T1 and all labeled T3 hunks", () => {
    const c = confusion([
      [5, 0, 0],
      [0, 0, 0],
      [3, 1, 4],
    ]);
    expect(noiseCounts(c)).toEqual({ noisy: 3, t3Total: 8 });
  });
});

describe("t1Precision", () => {
  it("is labeled T1 classified T1 over everything classified T1", () => {
    expect(
      t1Precision(
        confusion([
          [3, 0, 0],
          [1, 0, 0],
          [0, 0, 0],
        ]),
      ),
    ).toBe(0.75);
  });
  it("is 1 when nothing is classified T1", () => {
    expect(t1Precision(emptyConfusion())).toBe(1);
  });
});

describe("noiseGate", () => {
  it("passes at or below baseline plus allowance", () => {
    expect(noiseGate(0.5, 0.25, 0.25).pass).toBe(true);
    expect(noiseGate(0.1, 0.25, 0.05).pass).toBe(true);
  });
  it("fails above baseline plus allowance and names both rates", () => {
    const g = noiseGate(0.4, 0.25, 0.05);
    expect(g.pass).toBe(false);
    expect(g.message).toContain("40.0%");
    expect(g.message).toContain("25.0%");
  });
});

describe("t3CountGate", () => {
  it("passes when no labeled T3 hunks were removed, or the baseline has no count", () => {
    expect(t3CountGate(3, 3).pass).toBe(true);
    expect(t3CountGate(4, 3).pass).toBe(true);
    expect(t3CountGate(0, undefined).pass).toBe(true);
  });
  it("fails when there are fewer labeled T3 hunks than the baseline and names both counts", () => {
    const g = t3CountGate(2, 3);
    expect(g.pass).toBe(false);
    expect(g.message).toContain("2 labeled T3 hunks, baseline has 3");
  });
});

describe("loadCorpus", () => {
  it("rejects cases still marked needs_review", async () => {
    const root = await mkdtemp(join(tmpdir(), "focal-corpus-"));
    await mkdir(join(root, "x"));
    await writeFile(join(root, "x", "diff.patch"), "");
    await writeFile(join(root, "x", "expected.json"), JSON.stringify({ title: "t", needs_review: true, hunks: [] }));
    await expect(loadCorpus(root)).rejects.toThrow(/x: labels not reviewed/);
  });

  it("contains case file reads to the files directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "focal-corpus-"));
    await mkdir(join(root, "x", "files", "src"), { recursive: true });
    await writeFile(join(root, "x", "diff.patch"), "");
    await writeFile(join(root, "x", "expected.json"), JSON.stringify({ title: "t", hunks: [] }));
    await writeFile(join(root, "x", "files", "src", "a.ts"), "ok");
    await writeFile(join(root, "secret.txt"), "secret");
    const [c] = await loadCorpus(root);
    expect(await c!.readFile("src/a.ts")).toBe("ok");
    expect(await c!.readFile("../expected.json")).toBeNull();
    expect(await c!.readFile("../../secret.txt")).toBeNull();
    expect(await c!.readFile(join(root, "secret.txt"))).toBeNull();
  });

  it("rejects a --case name that matches no case as a usage error", async () => {
    const root = await mkdtemp(join(tmpdir(), "focal-corpus-"));
    await mkdir(join(root, "x"));
    await expect(loadCorpus(root, "nope")).rejects.toThrow(EvalUsageError);
    await expect(loadCorpus(root, "nope")).rejects.toThrow('no case named "nope"');
  });
});

describe("parseEvalArgs", () => {
  const base = "/repo/packages/core/eval";

  it("defaults to the committed corpus", () => {
    const a = parseEvalArgs([], base);
    expect(a.corpusDir).toBe(join(base, "corpus"));
    expect(a.corpusName).toBe("corpus");
  });

  it("resolves a relative --corpus against packages/core", () => {
    const a = parseEvalArgs(["--corpus", "eval/corpus-local"], base);
    expect(a.corpusDir).toBe("/repo/packages/core/eval/corpus-local");
    expect(a.corpusName).toBe("corpus-local");
  });

  it("accepts an absolute --corpus", () => {
    const a = parseEvalArgs(["--corpus", "/tmp/private/cases/"], base);
    expect(a.corpusDir).toBe("/tmp/private/cases");
    expect(a.corpusName).toBe("cases");
  });

  it("accepts a --max-missed-t1 rate between 0 and 1", () => {
    expect(parseEvalArgs(["--max-missed-t1", "0"], base).maxMissedT1).toBe(0);
    expect(parseEvalArgs(["--max-missed-t1", "1"], base).maxMissedT1).toBe(1);
  });

  it("defaults --max-noise-increase to 0.05 and validates it", () => {
    expect(parseEvalArgs([], base).maxNoiseIncrease).toBe(0.05);
    expect(parseEvalArgs(["--max-noise-increase", "0.2"], base).maxNoiseIncrease).toBe(0.2);
    for (const v of ["abc", "", "-0.1", "1.5"]) {
      expect(() => parseEvalArgs([`--max-noise-increase=${v}`], base)).toThrow(EvalUsageError);
    }
  });

  it("resolves --results-dir against packages/core, defaulting to eval/results", () => {
    expect(parseEvalArgs([], base).resultsDir).toBe(join(base, "results"));
    expect(parseEvalArgs(["--results-dir", "out"], base).resultsDir).toBe("/repo/packages/core/out");
    expect(parseEvalArgs(["--results-dir", "/tmp/r"], base).resultsDir).toBe("/tmp/r");
  });

  it("rejects an empty --case as a usage error", () => {
    expect(() => parseEvalArgs(["--case="], base)).toThrow(EvalUsageError);
  });

  it.each(["0.5", ".5", "1.0", "0", "1", "0.050"])("accepts the plain decimal rate %j", (v) => {
    expect(parseEvalArgs([`--max-missed-t1=${v}`], base).maxMissedT1).toBe(Number(v));
  });

  it.each(["abc", "", "-0.1", "1.5", "NaN", "0x1", "1e0", " 0.5", "+0.5", "1.01", "0."])(
    "rejects --max-missed-t1 %j as a usage error with exit code 2",
    (v) => {
      const err = (() => {
        try {
          parseEvalArgs([`--max-missed-t1=${v}`], base);
        } catch (e) {
          return e;
        }
      })();
      expect(err).toBeInstanceOf(EvalUsageError);
      expect((err as EvalUsageError).exitCode).toBe(2);
    },
  );

  it.each([
    [["--nope"], /Unknown option '--nope'/],
    [["--case"], /--case/],
    [["stray"], /positional/],
  ])("turns parseArgs errors for %j into one-line usage errors", (argv, message) => {
    let err: unknown;
    try {
      parseEvalArgs(argv, base);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EvalUsageError);
    expect((err as EvalUsageError).message).toMatch(message);
    expect((err as EvalUsageError).message).not.toContain("\n");
  });

  it("warns that --max-noise-increase 1 turns the noise gate off", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    parseEvalArgs(["--max-noise-increase", "1"], base);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("noise gate"));
    warn.mockClear();
    parseEvalArgs(["--max-noise-increase", "0.5"], base);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
