import fc from "fast-check";

/**
 * Parses an integer env override.
 * @param name Variable name, used in the warning.
 * @param raw Raw env value.
 * @param fallback Value used when `raw` is unset or not an integer of at least `min` (the latter also warns).
 * @param min Smallest accepted value.
 */
export function parseIntEnv(name: string, raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (raw.trim() !== "" && Number.isInteger(value) && value >= min) return value;
  console.warn(`${name}="${raw}" is not an integer >= ${min}; using ${fallback}`);
  return fallback;
}

/** Property-test run count; override with FOCAL_FC_RUNS (a positive integer). */
export const fcRuns = parseIntEnv("FOCAL_FC_RUNS", process.env.FOCAL_FC_RUNS, 200, 1);
/** Property-test seed, fixed so CI is deterministic; override with FOCAL_FC_SEED (a non-negative integer). */
export const fcSeed = parseIntEnv("FOCAL_FC_SEED", process.env.FOCAL_FC_SEED, 42, 0);

fc.configureGlobal({ seed: fcSeed, numRuns: fcRuns });
