import { z } from "zod";
import { LlmVerdictSchema } from "./types.js";

const UNSUPPORTED_KEYWORDS = new Set([
  "$schema",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
]);

/** Recursively removes JSON Schema keywords that structured outputs reject, keeping const, enum and anyOf. */
export function stripUnsupported(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripUnsupported);
  if (node === null || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => !UNSUPPORTED_KEYWORDS.has(key))
      .map(([key, value]) => [key, stripUnsupported(value)]),
  );
}

/** JSON Schema for `LlmVerdictSchema`, shared by every provider's structured output. */
export const VERDICT_JSON_SCHEMA = stripUnsupported(z.toJSONSchema(LlmVerdictSchema)) as Record<string, unknown>;
