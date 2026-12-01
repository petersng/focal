import { describe, expect, it } from "vitest";
import { ClassificationResultSchema } from "../src/types.js";

const valid = {
  schemaVersion: 1,
  coreVersion: "0.1.0",
  policyHash: "abc",
  headSha: "deadbeef",
  degraded: [],
  summary: null,
  hunks: [
    {
      fingerprint: "f1",
      file: "src/a.ts",
      startLine: 1,
      endLine: 3,
      symbol: "foo",
      parser: "tree-sitter",
      tier: 1,
      reasons: [{ source: "analyzer:prisma", detail: "reads User.ssn (@pii)" }],
      signals: [{ kind: "pii_access", detail: "User.ssn" }],
      complexity: { cyclomatic: 2, nesting: 1, addedBranches: 0, removedBranches: 0 },
      agentComments: [],
      explanations: [],
    },
  ],
};

describe("ClassificationResultSchema", () => {
  it("accepts a valid result", () => {
    expect(ClassificationResultSchema.parse(valid)).toEqual(valid);
  });

  it("rejects tier outside 1-3", () => {
    const bad = { ...valid, hunks: [{ ...valid.hunks[0], tier: 4 }] };
    expect(() => ClassificationResultSchema.parse(bad)).toThrow();
  });

  it("rejects an unknown reason source", () => {
    const bad = {
      ...valid,
      hunks: [{ ...valid.hunks[0], reasons: [{ source: "magic", detail: "x" }] }],
    };
    expect(() => ClassificationResultSchema.parse(bad)).toThrow();
  });

  it("defaults branch counts missing from older results to 0", () => {
    const old = { ...valid, hunks: [{ ...valid.hunks[0], complexity: { cyclomatic: 2, nesting: 1 } }] };
    expect(ClassificationResultSchema.parse(old).hunks[0]!.complexity).toEqual({
      cyclomatic: 2,
      nesting: 1,
      addedBranches: 0,
      removedBranches: 0,
    });
  });
});
