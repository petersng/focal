import { genericAnalyzer } from "./generic.js";
import { createPrismaAnalyzer } from "./prisma.js";
import { tsAuthAnalyzer } from "./ts-auth.js";
import type { Analyzer } from "./types.js";

export type { Analyzer, AnalyzerContext } from "./types.js";

/** Fresh set of built-in analyzers for one PR run. */
export function defaultAnalyzers(): Analyzer[] {
  return [genericAnalyzer, tsAuthAnalyzer, createPrismaAnalyzer()];
}
