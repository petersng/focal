import { z } from "zod";
import type { RawHunk } from "../split/split.js";
import { AgentCommentSchema, LineRangeSchema, type Signal, type Tier, TierSchema } from "../types.js";

// Strict objects and no length constraints, so the JSON Schema works with both providers' structured outputs.
export const LlmCommentSchema = z.strictObject({
  severity: AgentCommentSchema.shape.severity,
  body: z.string(),
  ranges: z.array(LineRangeSchema),
});
export type LlmComment = z.infer<typeof LlmCommentSchema>;

export const LlmExplanationSchema = z.strictObject({
  body: z.string(),
  ranges: z.array(LineRangeSchema),
});
export type LlmExplanation = z.infer<typeof LlmExplanationSchema>;

export const LlmVerdictSchema = z.strictObject({
  tier: TierSchema,
  reason: z.string(),
  comments: z.array(LlmCommentSchema),
  // Defaults to empty so custom clients written before explanations existed stay valid.
  explanations: z.array(LlmExplanationSchema).default([]),
});
export type LlmVerdict = z.infer<typeof LlmVerdictSchema>;
/** A verdict as a client may return it, before defaults are filled in. */
export type LlmVerdictInput = z.input<typeof LlmVerdictSchema>;

export interface HunkPromptInput {
  hunk: RawHunk;
  signals: Signal[];
  floor: Tier;
  prTitle: string;
}

export interface SummaryInput {
  prTitle: string;
  hunks: { file: string; symbol: string | null; tier: Tier; reasons: string[] }[];
}

/** Options for one LLM call. */
export interface LlmCallOptions {
  /** Cancels the request when aborted. */
  signal?: AbortSignal;
}

/** Provider-neutral interface used by `classify()`. */
export interface LlmClient {
  classifyHunk(input: HunkPromptInput, opts?: LlmCallOptions): Promise<LlmVerdictInput>;
  summarize(input: SummaryInput, opts?: LlmCallOptions): Promise<string>;
}

/** Any failure that should degrade a hunk to rules-only: network, refusal, malformed output. */
export class LlmUnavailableError extends Error {
  override name = "LlmUnavailableError";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}
