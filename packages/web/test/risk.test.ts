import type { HunkResult } from "@focal-review/core";
import { describe, expect, it } from "vitest";
import { byRisk, riskOf } from "../src/risk.js";

const hunk = (over: Partial<HunkResult> = {}): HunkResult => ({
  fingerprint: "f",
  file: "src/a.ts",
  startLine: 1,
  endLine: 2,
  symbol: null,
  parser: "tree-sitter",
  tier: 1,
  reasons: [],
  signals: [],
  complexity: null,
  agentComments: [],
  explanations: [],
  ...over,
});

describe("riskOf", () => {
  it("starts from the tier", () => {
    expect(riskOf(hunk({ tier: 1 })).score).toBe(50);
    expect(riskOf(hunk({ tier: 2 })).score).toBe(20);
    expect(riskOf(hunk({ tier: 3 }))).toEqual({ score: 0, parts: [] });
  });

  it("adds capped points for comments, distinct signal kinds and complexity, and explains them", () => {
    const risk = riskOf(
      hunk({
        agentComments: [
          { line: null, severity: "concern", body: "a", ranges: [] },
          { line: null, severity: "warning", body: "b", ranges: [] },
          { line: 3, severity: "info", body: "c", ranges: [] },
        ],
        signals: [
          { kind: "secrets", detail: "x" },
          { kind: "secrets", detail: "y" },
          { kind: "pii_access", detail: "z" },
        ],
        complexity: { cyclomatic: 20, nesting: 2, addedBranches: 4, removedBranches: 0 },
      }),
    );
    expect(risk.score).toBe(50 + 25 + 16 + 4 + 5);
    expect(risk.parts).toEqual([
      "+50 tier 1",
      "+25 review comments",
      "+16 secrets, pii access",
      "+4 added branches",
      "+5 cyclomatic 20",
    ]);
  });

  it("never exceeds 100", () => {
    const concern = { line: null, severity: "concern" as const, body: "x", ranges: [] };
    const kinds = ["secrets", "pii_access", "auth_change", "sql_raw", "crypto"] as const;
    const risk = riskOf(
      hunk({
        agentComments: Array.from({ length: 5 }, () => concern),
        signals: kinds.map((kind) => ({ kind, detail: "" })),
        complexity: { cyclomatic: 50, nesting: 9, addedBranches: 40, removedBranches: 0 },
      }),
    );
    expect(risk.score).toBe(100);
  });
});

describe("byRisk", () => {
  it("orders by score, then file and line", () => {
    const ranked = byRisk([
      hunk({ fingerprint: "late", file: "src/b.ts" }),
      hunk({
        fingerprint: "risky",
        file: "src/z.ts",
        agentComments: [{ line: null, severity: "concern", body: "", ranges: [] }],
      }),
      hunk({ fingerprint: "second", file: "src/a.ts", startLine: 9 }),
      hunk({ fingerprint: "first", file: "src/a.ts", startLine: 1 }),
    ]);
    expect(ranked.map((r) => r.hunk.fingerprint)).toEqual(["risky", "first", "second", "late"]);
  });
});
