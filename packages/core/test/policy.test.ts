import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, loadPolicy, PolicyError, policyHash } from "../src/policy/load.js";

const yaml = `
version: 1
default_tier: 3
tiers:
  1:
    paths: ["src/auth/**"]
    signals: [pii_access, auth_change]
    complexity: { cyclomatic_gt: 15, nesting_gt: 4 }
  2:
    paths: ["src/services/**"]
    complexity: { cyclomatic_gt: 7 }
  3:
    paths: ["**/*.test.ts"]
pii:
  prisma_annotation: "@pii"
  fields: ["User.ssn"]
llm:
  provider: anthropic
  model: claude-opus-5-5
  mode: escalate_only
`;

describe("loadPolicy", () => {
  it("parses a full policy", () => {
    const p = loadPolicy(yaml);
    expect(p.tiers[1]?.signals).toEqual(["pii_access", "auth_change"]);
    expect(p.tiers[2]?.complexity).toEqual({ cyclomatic_gt: 7 });
    expect(p.pii.fields).toEqual(["User.ssn"]);
    expect(p.llm).toMatchObject({ provider: "anthropic", mode: "escalate_only", effort: "low" });
  });

  it("returns defaults when the file is absent", () => {
    expect(loadPolicy(null)).toEqual(DEFAULT_POLICY);
  });

  it("throws PolicyError with the path of the bad field", () => {
    expect(() => loadPolicy("version: 1\nllm: { provider: gemini }")).toThrow(PolicyError);
    expect(() => loadPolicy("version: 1\nllm: { provider: gemini }")).toThrow(/llm\.provider/);
  });

  it("throws PolicyError on invalid YAML", () => {
    expect(() => loadPolicy("version: [1")).toThrow(PolicyError);
  });

  it("keeps default T1 and T2 rules for tiers the file does not define", () => {
    const p = loadPolicy("version: 1\nllm: { mode: off }");
    expect(p.tiers[1]).toEqual(DEFAULT_POLICY.tiers[1]);
    expect(p.tiers[2]).toEqual(DEFAULT_POLICY.tiers[2]);
    expect(p.tiers[3]).toBeUndefined();
  });

  it("keeps default T1 signals when only T3 is defined", () => {
    const p = loadPolicy(`version: 1\ntiers:\n  3:\n    paths: ["**/*.test.ts"]`);
    expect(p.tiers[1]?.signals).toEqual(DEFAULT_POLICY.tiers[1]?.signals);
    expect(p.tiers[3]?.paths).toEqual(["**/*.test.ts"]);
  });

  it("lets a defined tier replace its default entirely", () => {
    const p = loadPolicy("version: 1\ntiers:\n  1:\n    signals: []");
    expect(p.tiers[1]).toEqual({ paths: [], signals: [] });
    expect(p.tiers[2]).toEqual(DEFAULT_POLICY.tiers[2]);
  });

  it("rejects unknown version", () => {
    expect(() => loadPolicy("version: 2")).toThrow(/version/);
  });
});

describe("policyHash", () => {
  it("is stable regardless of key order", () => {
    const a = loadPolicy("version: 1\ndefault_tier: 3\nllm: { mode: off }");
    const b = loadPolicy("llm: { mode: off }\ndefault_tier: 3\nversion: 1");
    expect(policyHash(a)).toBe(policyHash(b));
  });
});
