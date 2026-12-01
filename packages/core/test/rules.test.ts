import { describe, expect, it } from "vitest";
import { loadPolicy } from "../src/policy/load.js";
import { evaluateRules } from "../src/rules/evaluate.js";
import type { RawHunk } from "../src/split/split.js";

const policy = loadPolicy(`
version: 1
tiers:
  1:
    paths: ["src/billing/**"]
    signals: [pii_access]
    complexity: { cyclomatic_gt: 15 }
  2:
    paths: ["src/services/**"]
    complexity: { cyclomatic_gt: 7 }
  3:
    paths: ["**/*.test.ts"]
`);

const hunk = (file: string, cyclomatic = 1, addedBranches = 0, nesting = 0, removedBranches = 0): RawHunk => ({
  file,
  startLine: 1,
  endLine: 2,
  symbol: "f",
  parser: "tree-sitter",
  complexity: { cyclomatic, nesting, addedBranches, removedBranches },
  text: "",
  changedText: "",
});

describe("evaluateRules", () => {
  it("defaults to default_tier", () => {
    expect(evaluateRules(hunk("src/x.ts"), [], policy)).toEqual({ floor: 3, reasons: [] });
  });

  it("applies T1 paths", () => {
    const r = evaluateRules(hunk("src/billing/charge.ts"), [], policy);
    expect(r.floor).toBe(1);
    expect(r.reasons).toEqual([{ source: "rule", detail: 'File is in a tier 1 area ("src/billing/**")' }]);
  });

  it("applies T2 complexity", () => {
    const r = evaluateRules(hunk("src/x.ts", 9, 1), [], policy);
    expect(r.floor).toBe(2);
    expect(r.reasons[0]!.detail).toBe("Adds 1 branch in a complex function (complexity 9, limit 7)");
  });

  it("ignores complexity when the change adds no branches", () => {
    expect(evaluateRules(hunk("src/x.ts", 66, 0), [], policy)).toEqual({ floor: 3, reasons: [] });
  });

  it("fires T1 complexity when branches are added", () => {
    const r = evaluateRules(hunk("src/billing/x.ts", 66, 2), [], policy);
    expect(r.floor).toBe(1);
    expect(r.reasons.map((x) => x.detail)).toContain("Adds 2 branches in a complex function (complexity 66, limit 15)");
  });

  it("treats removed branches as a change", () => {
    const r = evaluateRules(hunk("src/x.ts", 20, 0, 1, 1), [], policy);
    expect(r.floor).toBe(1);
    expect(r.reasons[0]!.detail).toBe(
      "Changes 1 branch (0 added, 1 removed) in a complex function (complexity 20, limit 15)",
    );
  });

  it("gates nesting on added branches", () => {
    const p = loadPolicy(`version: 1\ntiers:\n  1:\n    complexity: { nesting_gt: 4 }`);
    expect(evaluateRules(hunk("src/x.ts", 1, 0, 6), [], p).floor).toBe(3);
    const r = evaluateRules(hunk("src/x.ts", 1, 1, 6), [], p);
    expect(r.floor).toBe(1);
    expect(r.reasons[0]!.detail).toBe("Adds 1 branch in deeply nested code (6 levels, limit 4)");
  });

  it("signals beat T3 paths", () => {
    const r = evaluateRules(hunk("src/users.test.ts"), [{ kind: "pii_access", detail: "User.ssn" }], policy);
    expect(r.floor).toBe(1);
    expect(r.reasons[0]!.detail).toBe("Touches personal data");
  });

  it("records T3 path matches", () => {
    expect(evaluateRules(hunk("src/a.test.ts"), [], policy)).toEqual({
      floor: 3,
      reasons: [{ source: "rule", detail: 'File is in a tier 3 area ("**/*.test.ts")' }],
    });
  });

  it("matches dotfiles", () => {
    const p = loadPolicy(`version: 1\ntiers:\n  1:\n    paths: ["**/.github/**"]`);
    expect(evaluateRules(hunk(".github/workflows/ci.yml"), [], p).floor).toBe(1);
  });

  it("drops a tier's path match when one of its ! globs matches", () => {
    const p = loadPolicy(
      `version: 1\ntiers:\n  2:\n    paths: ["src/**", "!**/__tests__/**", "!**/*.md"]\n  3:\n    paths: ["**/__tests__/**"]`,
    );
    expect(evaluateRules(hunk("src/a/b.ts"), [], p)).toEqual({
      floor: 2,
      reasons: [{ source: "rule", detail: 'File is in a tier 2 area ("src/**")' }],
    });
    expect(evaluateRules(hunk("src/a/__tests__/sub/h.ts"), [], p)).toEqual({
      floor: 3,
      reasons: [{ source: "rule", detail: 'File is in a tier 3 area ("**/__tests__/**")' }],
    });
    expect(evaluateRules(hunk("src/README.md"), [], p)).toEqual({ floor: 3, reasons: [] });
  });

  it("treats a leading !( as an extglob, not an exclude", () => {
    const p = loadPolicy(`version: 1\ntiers:\n  1:\n    paths: ["!(docs)/**"]`);
    expect(evaluateRules(hunk("src/a.ts"), [], p).floor).toBe(1);
    expect(evaluateRules(hunk("docs/a.ts"), [], p).floor).toBe(3);
  });

  it("lets T3 paths lower the floor below default_tier", () => {
    const p = loadPolicy(`version: 1\ndefault_tier: 2\ntiers:\n  3:\n    paths: ["**/*.test.ts"]`);
    expect(evaluateRules(hunk("src/a.test.ts"), [], p)).toEqual({
      floor: 3,
      reasons: [{ source: "rule", detail: 'File is in a tier 3 area ("**/*.test.ts")' }],
    });
    expect(evaluateRules(hunk("src/a.ts"), [], p)).toEqual({ floor: 2, reasons: [] });
  });
});

describe("evaluateRules on comment and import hunks", () => {
  const trivial = (file: string, trivia: "comment" | "import"): RawHunk => ({
    ...hunk(file),
    trivia,
  });

  it("skips T1 and T2 paths for a comment-only hunk", () => {
    expect(evaluateRules(trivial("src/billing/charge.ts", "comment"), [], policy)).toEqual({ floor: 3, reasons: [] });
    expect(evaluateRules(trivial("src/services/a.ts", "comment"), [], policy)).toEqual({ floor: 3, reasons: [] });
  });

  it("caps a T1 path at T2 for an import-only hunk", () => {
    expect(evaluateRules(trivial("src/billing/charge.ts", "import"), [], policy)).toEqual({
      floor: 2,
      reasons: [{ source: "rule", detail: 'File is in a tier 1 area ("src/billing/**"), but only imports changed' }],
    });
    expect(evaluateRules(trivial("src/services/a.ts", "import"), [], policy).floor).toBe(2);
  });

  it("still applies signals to comment and import hunks", () => {
    const signal = { kind: "pii_access" as const, detail: "email" };
    expect(evaluateRules(trivial("src/billing/charge.ts", "comment"), [signal], policy).floor).toBe(1);
  });
});
