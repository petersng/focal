import { createHash } from "node:crypto";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { PolicySchema, type Policy } from "./schema.js";

export type { LlmConfig, LlmContext, Policy, TierRule } from "./schema.js";

/** Raised for any invalid `.focal.yml`. The message is shown verbatim in the check run. */
export class PolicyError extends Error {
  override name = "PolicyError";
}

/** Policy used when a repo has no `.focal.yml`. Signals and complexity still apply. */
export const DEFAULT_POLICY: Policy = PolicySchema.parse({
  version: 1,
  tiers: {
    1: {
      signals: ["pii_access", "auth_change", "secrets", "sql_raw", "crypto"],
      complexity: { cyclomatic_gt: 15, nesting_gt: 4 },
    },
    2: { complexity: { cyclomatic_gt: 7 } },
  },
});

/**
 * Parses and validates `.focal.yml`.
 * T1 and T2 rules the file does not define come from `DEFAULT_POLICY`; a defined tier replaces its default entirely.
 * @param yamlText File contents, or null when the file does not exist.
 * @throws PolicyError on invalid YAML or schema violations. Never falls back silently.
 */
export function loadPolicy(yamlText: string | null): Policy {
  if (yamlText === null) return DEFAULT_POLICY;
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (err) {
    throw new PolicyError(`.focal.yml is not valid YAML: ${err instanceof YAMLParseError ? err.message : String(err)}`);
  }
  const result = PolicySchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new PolicyError(`.focal.yml is invalid:\n${issues.join("\n")}`);
  }
  const { tiers } = result.data;
  return {
    ...result.data,
    tiers: { ...tiers, 1: tiers[1] ?? DEFAULT_POLICY.tiers[1], 2: tiers[2] ?? DEFAULT_POLICY.tiers[2] },
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** Hash of the effective policy, so accuracy can be compared across policy changes. */
export function policyHash(policy: Policy): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(policy)))
    .digest("hex")
    .slice(0, 16);
}
