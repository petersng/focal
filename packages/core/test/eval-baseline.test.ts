import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvalUsageError, parseEvalArgs } from "../eval/args.js";
import { baselinePath, buildBaseline, compareBaseline, parseBaseline, removedCases } from "../eval/baseline.js";
import type { HunkResult } from "../src/types.js";

const h = (
  fingerprint: string,
  tier: 1 | 2 | 3,
  symbol: string | null = "f",
  file = "a.ts",
  startLine = 3,
): HunkResult => ({
  fingerprint,
  file,
  startLine,
  endLine: 9,
  symbol,
  parser: "tree-sitter",
  tier,
  reasons: [],
  signals: [],
  complexity: null,
  agentComments: [],
  explanations: [],
});

const run = (...hunks: HunkResult[]) => [{ name: "c1", hunks }];

describe("buildBaseline", () => {
  it("stores only file, symbol, startLine and tier per fingerprint occurrence, plus the noise counts", () => {
    const baseline = buildBaseline("corpus", run(h("fp1", 1)), 0.25, 4);
    expect(baseline).toEqual({
      version: 1,
      corpus: "corpus",
      noiseRate: 0.25,
      t3Count: 4,
      cases: { c1: { "fp1#0": { file: "a.ts", symbol: "f", startLine: 3, tier: 1 } } },
    });
  });
});

describe("buildBaseline repeated fingerprints", () => {
  it("keys each occurrence by its index in hunk order", () => {
    const baseline = buildBaseline("corpus", run(h("fp1", 3), h("fp1", 1), h("fp1", 2)), 0, 0);
    expect(Object.entries(baseline.cases.c1!).map(([k, e]) => [k, e.tier])).toEqual([
      ["fp1#0", 3],
      ["fp1#1", 1],
      ["fp1#2", 2],
    ]);
  });
});

describe("compareBaseline", () => {
  const ran = (...names: string[]) => new Set(names);
  const baseline = buildBaseline("corpus", run(h("fp1", 1), h("fp2", 3)), 0, 0);

  it("reports nothing when identical", () => {
    expect(compareBaseline(baseline, run(h("fp1", 1), h("fp2", 3)), ran("c1"))).toEqual({
      t1Drops: [],
      changes: [],
      added: [],
      removed: [],
    });
  });

  it("treats T1 to T3 as a t1 drop", () => {
    const diff = compareBaseline(baseline, run(h("fp1", 3), h("fp2", 3)), ran("c1"));
    expect(diff.t1Drops).toEqual([{ case: "c1", file: "a.ts", symbol: "f", startLine: 3, from: 1, to: 3 }]);
    expect(diff.changes).toEqual([]);
  });

  it("treats T3 to T1 as a plain change", () => {
    const diff = compareBaseline(baseline, run(h("fp1", 1), h("fp2", 1)), ran("c1"));
    expect(diff.t1Drops).toEqual([]);
    expect(diff.changes).toEqual([{ case: "c1", file: "a.ts", symbol: "f", startLine: 3, from: 3, to: 1 }]);
  });

  it("reports new fingerprints as added and missing non-T1 ones as removed, not as drops", () => {
    const diff = compareBaseline(baseline, run(h("fp1", 1), h("fp3", 2)), ran("c1"));
    expect(diff.added).toEqual([{ case: "c1", file: "a.ts", symbol: "f", startLine: 3, to: 2 }]);
    expect(diff.removed).toEqual([{ case: "c1", file: "a.ts", symbol: "f", startLine: 3, from: 3 }]);
    expect(diff.t1Drops).toEqual([]);
  });

  it("treats T2 to T3 as a plain change", () => {
    const b = buildBaseline("corpus", run(h("fp1", 2)), 0, 0);
    const diff = compareBaseline(b, run(h("fp1", 3)), ran("c1"));
    expect(diff.t1Drops).toEqual([]);
    expect(diff.changes).toEqual([{ case: "c1", file: "a.ts", symbol: "f", startLine: 3, from: 2, to: 3 }]);
  });

  it("treats a wholly new case as added", () => {
    const diff = compareBaseline(
      baseline,
      [...run(h("fp1", 1), h("fp2", 3)), { name: "c2", hunks: [h("x", 2)] }],
      ran("c1", "c2"),
    );
    expect(diff.added).toHaveLength(1);
    expect(diff.added[0]!.case).toBe("c2");
  });
});

describe("compareBaseline replaced fingerprints", () => {
  const ran = new Set(["c1"]);
  const baseline = buildBaseline("corpus", run(h("fp1", 1), h("top", 1, null, "b.ts", 10)), 0, 0);
  const keepTop = h("top", 1, null, "b.ts", 10);

  it("reports a removed T1 whose same file and symbol replacement is lower as a replaced drop", () => {
    const diff = compareBaseline(baseline, run(h("fp9", 3), keepTop), ran);
    expect(diff.t1Drops).toEqual([
      { case: "c1", file: "a.ts", symbol: "f", startLine: 3, from: 1, to: 3, dropKind: "replaced" },
    ]);
    expect(diff.removed).toEqual([]);
    expect(diff.added).toEqual([{ case: "c1", file: "a.ts", symbol: "f", startLine: 3, to: 3 }]);
  });

  it("does not report a drop when the replacement is still T1", () => {
    const diff = compareBaseline(baseline, run(h("fp9", 3, "f", "a.ts", 1), h("fp8", 1), keepTop), ran);
    expect(diff.t1Drops).toEqual([]);
    expect(diff.removed).toHaveLength(1);
  });

  it("reports a removed T1 with no replacement in the same file and symbol as a missing drop", () => {
    const diff = compareBaseline(baseline, run(h("fp9", 1, "g"), h("fp8", 1, "f", "c.ts"), keepTop), ran);
    expect(diff.t1Drops).toEqual([
      { case: "c1", file: "a.ts", symbol: "f", startLine: 3, from: 1, dropKind: "missing" },
    ]);
  });

  it("pairs a symbol-less T1 with the nearest added hunk in the same file", () => {
    const diff = compareBaseline(
      baseline,
      run(h("fp1", 1), h("far", 1, null, "b.ts", 50), h("near", 3, "x", "b.ts", 12)),
      ran,
    );
    expect(diff.t1Drops).toEqual([
      { case: "c1", file: "b.ts", symbol: null, startLine: 10, from: 1, to: 3, dropKind: "replaced" },
    ]);
  });
});

describe("compareBaseline scope", () => {
  const baseline = {
    ...buildBaseline("corpus", run(h("fp1", 1)), 0, 0),
    cases: {
      ...buildBaseline("corpus", run(h("fp1", 1)), 0, 0).cases,
      c2: { "gone#0": { file: "b.ts", symbol: null, startLine: 1, tier: 2 as const } },
    },
  };

  it("does not report baseline cases that were not run as removed", () => {
    expect(compareBaseline(baseline, run(h("fp1", 1)), new Set(["c1"])).removed).toEqual([]);
  });

  it("ignores cases outside ranCases even when their tiers differ", () => {
    const perCase = [...run(h("fp1", 1)), { name: "c2", hunks: [h("gone", 3, null, "b.ts", 1)] }];
    expect(compareBaseline(baseline, perCase, new Set(["c1"]))).toEqual({
      t1Drops: [],
      changes: [],
      added: [],
      removed: [],
    });
  });

  it("still reports missing hunks inside a case that ran", () => {
    expect(compareBaseline(baseline, [{ name: "c2", hunks: [] }], new Set(["c2"])).removed).toHaveLength(1);
  });

  it("detects one of two identical T1 hunks dropping", () => {
    const twice = buildBaseline("corpus", run(h("fp1", 1), h("fp1", 1)), 0, 0);
    expect(compareBaseline(twice, run(h("fp1", 1), h("fp1", 1)), new Set(["c1"]))).toEqual({
      t1Drops: [],
      changes: [],
      added: [],
      removed: [],
    });
    expect(compareBaseline(twice, run(h("fp1", 1)), new Set(["c1"])).t1Drops).toEqual([
      { case: "c1", file: "a.ts", symbol: "f", startLine: 3, from: 1, dropKind: "missing" },
    ]);
    expect(compareBaseline(twice, run(h("fp1", 1), h("fp1", 3)), new Set(["c1"])).t1Drops).toEqual([
      { case: "c1", file: "a.ts", symbol: "f", startLine: 3, from: 1, to: 3 },
    ]);
  });
});

describe("parseBaseline", () => {
  const valid = buildBaseline("corpus", run(h("fp1", 1)), 0.25, 0);
  const parse = (value: unknown) => () => parseBaseline(JSON.stringify(value), "/r/b.json", "corpus");

  it("returns a valid baseline unchanged", () => {
    expect(parse(valid)()).toEqual(valid);
  });

  it("reads a baseline without occurrence keys or t3Count as first occurrences", () => {
    const { t3Count: _, ...legacy } = { ...valid, cases: { c1: { fp1: valid.cases.c1!["fp1#0"]! } } };
    expect(parse(legacy)()).toEqual({ ...legacy, cases: valid.cases });
  });

  it.each([
    ["malformed JSON", "{", /not valid JSON/],
    ["a wrong version", JSON.stringify({ ...valid, version: 2 }), /version/],
    ["a missing cases map", JSON.stringify({ ...valid, cases: undefined }), /cases/],
    ["a negative t3Count", JSON.stringify({ ...valid, t3Count: -1 }), /t3Count/],
    [
      "a bad entry tier",
      JSON.stringify({ ...valid, cases: { c1: { "fp1#0": { ...valid.cases.c1!["fp1#0"], tier: 4 } } } }),
      /tier/,
    ],
    ["another corpus", JSON.stringify({ ...valid, corpus: "other" }), /corpus "other", expected "corpus"/],
  ])("rejects %s as a usage error naming the file", (_, text, reason) => {
    let err: unknown;
    try {
      parseBaseline(text, "/r/b.json", "corpus");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EvalUsageError);
    expect((err as Error).message).toContain("Invalid baseline /r/b.json");
    expect((err as Error).message).toMatch(reason);
  });
});

describe("baselinePath", () => {
  it("puts the public corpus baseline under eval/baselines", () => {
    expect(baselinePath("/r/eval/corpus", "corpus", "/r/eval")).toBe("/r/eval/baselines/corpus.json");
  });
  it("puts other corpus baselines inside the corpus dir", () => {
    expect(baselinePath("/r/eval/corpus-local", "corpus-local", "/r/eval")).toBe("/r/eval/corpus-local/baseline.json");
  });
});

describe("private corpus baselines", () => {
  const repoRoot = join(import.meta.dirname, "../../..");
  const ignored = (path: string) =>
    spawnSync("git", ["check-ignore", "--no-index", "-q", path], { cwd: repoRoot }).status === 0;

  it.each(["packages/core/eval/corpus-local/baseline.json", "packages/core/eval/corpus-acme/baseline.json"])(
    "git-ignores %s",
    (path) => expect(ignored(path)).toBe(true),
  );

  it("keeps the public corpus baseline tracked", () => {
    expect(ignored("packages/core/eval/baselines/corpus.json")).toBe(false);
  });
});

describe("parseEvalArgs --update-baseline", () => {
  it("defaults to false and parses the flag", () => {
    expect(parseEvalArgs([], "/r/eval").updateBaseline).toBe(false);
    expect(parseEvalArgs(["--update-baseline"], "/r/eval").updateBaseline).toBe(true);
  });

  it.each([["--llm"], ["--case=x"]])("rejects --update-baseline with %s as a usage error", (flag) => {
    expect(() => parseEvalArgs(["--update-baseline", flag], "/r/eval")).toThrow(EvalUsageError);
  });
});

describe("parseEvalArgs --require-baseline", () => {
  it("defaults to false and is set by the flag", () => {
    expect(parseEvalArgs([], "/r/eval").requireBaseline).toBe(false);
    expect(parseEvalArgs(["--require-baseline"], "/r/eval").requireBaseline).toBe(true);
  });
});

describe("removedCases", () => {
  const baseline = buildBaseline(
    "corpus",
    [
      { name: "c1", hunks: [h("fp1", 1)] },
      { name: "c2", hunks: [h("fp2", 3), h("fp3", 3)] },
    ],
    0,
    0,
  );

  it("lists baseline cases that did not run, with their hunk and T1 counts", () => {
    expect(removedCases(baseline, new Set(["c1"]))).toEqual([{ name: "c2", hunks: 2, t1: 0 }]);
    expect(removedCases(baseline, new Set(["c2"]))).toEqual([{ name: "c1", hunks: 1, t1: 1 }]);
  });

  it("is empty when every baseline case ran", () => {
    expect(removedCases(baseline, new Set(["c1", "c2", "c3"]))).toEqual([]);
  });
});
