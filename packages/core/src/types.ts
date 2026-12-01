import { z } from "zod";

export const CORE_VERSION = "0.2.0";

export const TierSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
/** Review tier. 1 = human must review, 3 = trivial. Lower is more severe. */
export type Tier = z.infer<typeof TierSchema>;

export const ReasonSourceSchema = z.union([
  z.literal("rule"),
  z.literal("llm"),
  z.templateLiteral(["analyzer:", z.string()]),
]);

export const ReasonSchema = z.object({ source: ReasonSourceSchema, detail: z.string() });
/** Why a hunk received its tier. */
export type Reason = z.infer<typeof ReasonSchema>;

export const SignalKindSchema = z.enum(["pii_access", "auth_change", "secrets", "sql_raw", "crypto"]);
export type SignalKind = z.infer<typeof SignalKindSchema>;

/** Plain-English name of each signal kind, for reasons people read. */
export const SIGNAL_LABELS: Record<SignalKind, string> = {
  pii_access: "Touches personal data",
  auth_change: "Changes login or permission code",
  secrets: "Handles secrets",
  sql_raw: "Uses raw SQL",
  crypto: "Uses encryption or hashing",
};

export const SignalSchema = z.object({ kind: SignalKindSchema, detail: z.string() });
/** A fact an analyzer found in a hunk. */
export type Signal = z.infer<typeof SignalSchema>;

export const ComplexitySchema = z.object({
  cyclomatic: z.number().int(),
  nesting: z.number().int(),
  /** Decision points and counted boolean operators that start on an added line. */
  addedBranches: z.number().int().default(0),
  /** Branch keywords and boolean operators on deleted lines of the hunk. Both counts default to 0 for older results. */
  removedBranches: z.number().int().default(0),
});
export type Complexity = z.infer<typeof ComplexitySchema>;

export const LineRangeSchema = z.strictObject({ start: z.number().int(), end: z.number().int() });
/** Inclusive new-file line range. */
export type LineRange = z.infer<typeof LineRangeSchema>;

export const AgentCommentSchema = z.strictObject({
  /** First line the comment refers to, for placing it in a diff. */
  line: z.number().int().nullable(),
  severity: z.enum(["info", "warning", "concern"]),
  body: z.string(),
  /** Lines to review, inside the hunk. Empty for results stored before ranges existed. */
  ranges: z.array(LineRangeSchema).default([]),
});
export type AgentComment = z.infer<typeof AgentCommentSchema>;

export const ExplanationSchema = z.strictObject({
  /** First line the explanation covers, for placing it in a diff. */
  line: z.number().int().nullable(),
  body: z.string(),
  /** Lines it explains, inside the hunk. */
  ranges: z.array(LineRangeSchema),
});
/** A plain-language note on what a section of a hunk does, to help a reviewer read it. */
export type Explanation = z.infer<typeof ExplanationSchema>;

export const HunkResultSchema = z.object({
  fingerprint: z.string(),
  file: z.string(),
  startLine: z.number().int(),
  endLine: z.number().int(),
  symbol: z.string().nullable(),
  parser: z.enum(["tree-sitter", "fallback"]),
  tier: TierSchema,
  reasons: z.array(ReasonSchema),
  signals: z.array(SignalSchema),
  complexity: ComplexitySchema.nullable(),
  agentComments: z.array(AgentCommentSchema),
  /** What each section of the hunk does. Empty for tier 3 hunks and results stored before explanations existed. */
  explanations: z.array(ExplanationSchema).default([]),
});
/** One classified hunk. Holds no diff text, though AI comments and explanations may quote short bits of code. */
export type HunkResult = z.infer<typeof HunkResultSchema>;

export const DegradedSchema = z.enum(["llm", "llm_partial"]);
export type Degraded = z.infer<typeof DegradedSchema>;

export const ClassificationResultSchema = z.object({
  schemaVersion: z.literal(1),
  coreVersion: z.string(),
  policyHash: z.string(),
  headSha: z.string(),
  degraded: z.array(DegradedSchema),
  summary: z.string().nullable(),
  hunks: z.array(HunkResultSchema),
});
/** Versioned contract between core, action and server. */
export type ClassificationResult = z.infer<typeof ClassificationResultSchema>;
