import { z } from "zod";
import { SignalKindSchema, TierSchema } from "../types.js";

const TierRuleSchema = z.strictObject({
  paths: z.array(z.string()).default([]),
  signals: z.array(SignalKindSchema).default([]),
  complexity: z
    .strictObject({
      cyclomatic_gt: z.number().int().positive().optional(),
      nesting_gt: z.number().int().positive().optional(),
    })
    .optional(),
});
/** Rule for one tier: path globs, signal kinds and complexity thresholds. */
export type TierRule = z.infer<typeof TierRuleSchema>;

const LlmContextSchema = z.strictObject({
  app: z.string().max(2000).default(""),
  critical: z.array(z.string().min(1).max(300)).max(30).default([]),
});
/** What the application does and which areas are critical, from the trusted base-branch policy. */
export type LlmContext = z.infer<typeof LlmContextSchema>;

const LlmConfigSchema = z.strictObject({
  provider: z.enum(["anthropic", "bedrock", "openai", "ollama"]).default("anthropic"),
  model: z.string().default("claude-opus-5-5"),
  mode: z.enum(["escalate_only", "off"]).default("escalate_only"),
  effort: z.enum(["low", "medium", "high"]).default("low"),
  base_url: z.url().optional(),
  max_hunks: z.number().int().positive().default(200),
  context: LlmContextSchema.default(LlmContextSchema.parse({})),
});
/** LLM settings from `.focal.yml`. */
export type LlmConfig = z.infer<typeof LlmConfigSchema>;

export const PolicySchema = z.strictObject({
  version: z.literal(1),
  default_tier: TierSchema.default(3),
  tiers: z
    .strictObject({ 1: TierRuleSchema.optional(), 2: TierRuleSchema.optional(), 3: TierRuleSchema.optional() })
    .default({}),
  pii: z
    .strictObject({
      prisma_annotation: z.string().default("@pii"),
      fields: z.array(z.string()).default([]),
      schema_path: z.string().default("prisma/schema.prisma"),
    })
    .default({ prisma_annotation: "@pii", fields: [], schema_path: "prisma/schema.prisma" }),
  llm: LlmConfigSchema.default(LlmConfigSchema.parse({})),
});
/** Parsed `.focal.yml`. */
export type Policy = z.infer<typeof PolicySchema>;
