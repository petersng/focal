import { basename, resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";

export interface EvalArgs {
  llm: boolean;
  maxMissedT1: number;
  /** Allowed noise-rate increase over the baseline before the run fails. */
  maxNoiseIncrease: number;
  case: string | undefined;
  /** Write the tier baseline after the run instead of failing on drift. */
  updateBaseline: boolean;
  /** Fail instead of skipping the baseline gates when the baseline file is missing. */
  requireBaseline: boolean;
  /** Absolute path of the corpus directory. */
  corpusDir: string;
  /** Corpus directory basename, used in the results filename. */
  corpusName: string;
  /** Absolute path of the directory results files are written to. */
  resultsDir: string;
}

/** An invalid eval flag or input file. The runner prints the message and exits with `exitCode`. */
export class EvalUsageError extends Error {
  readonly exitCode = 2;
}

/** A plain decimal between 0 and 1: no sign, exponent, hex or surrounding whitespace. */
const RATE = /^(0(\.\d+)?|1(\.0+)?|\.\d+)$/;

const parseRate = (raw: string, flag: string) => {
  if (!RATE.test(raw)) throw new EvalUsageError(`${flag} must be a decimal between 0 and 1, got "${raw}"`);
  return Number(raw);
};

/** Runs node's `parseArgs`, turning its errors (unknown option, missing value, stray positional) into usage errors. */
const parseFlags = <T extends ParseArgsConfig>(config: T) => {
  try {
    return parseArgs(config);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code !== "string" || !code.startsWith("ERR_PARSE_ARGS")) throw err;
    throw new EvalUsageError((err as Error).message.split("\n")[0]);
  }
};

/**
 * Parses the eval runner's CLI flags.
 * @param argv Arguments after the script name.
 * @param evalDir Absolute path of `packages/core/eval`; a relative `--corpus` or `--results-dir` resolves against its parent (`packages/core`).
 * @returns The parsed flags with the corpus and results directories resolved.
 * @throws EvalUsageError on an unknown flag, a missing flag value or a positional argument, when `--max-missed-t1` or
 * `--max-noise-increase` is not a plain decimal between 0 and 1, `--case` is empty, or `--update-baseline` is
 * combined with `--llm` or `--case`.
 */
export function parseEvalArgs(argv: string[], evalDir: string): EvalArgs {
  const { values } = parseFlags({
    args: argv,
    options: {
      llm: { type: "boolean", default: false },
      "max-missed-t1": { type: "string", default: "0.05" },
      "max-noise-increase": { type: "string", default: "0.05" },
      case: { type: "string" },
      "update-baseline": { type: "boolean", default: false },
      "require-baseline": { type: "boolean", default: false },
      corpus: { type: "string", default: "eval/corpus" },
      "results-dir": { type: "string", default: "eval/results" },
    },
  });
  const maxMissedT1 = parseRate(values["max-missed-t1"], "--max-missed-t1");
  const maxNoiseIncrease = parseRate(values["max-noise-increase"], "--max-noise-increase");
  if (maxNoiseIncrease === 1)
    console.warn("--max-noise-increase 1 allows any noise rate; the noise gate is effectively off");
  if (values.case === "") throw new EvalUsageError("--case needs a case name");
  if (values["update-baseline"] && values.llm)
    throw new EvalUsageError("--update-baseline cannot be combined with --llm; baselines are rules-only");
  if (values["update-baseline"] && values.case)
    throw new EvalUsageError("--update-baseline cannot be combined with --case");
  const corpusDir = resolve(evalDir, "..", values.corpus);
  return {
    llm: values.llm,
    maxMissedT1,
    maxNoiseIncrease,
    case: values.case,
    updateBaseline: values["update-baseline"],
    requireBaseline: values["require-baseline"],
    corpusDir,
    corpusName: basename(corpusDir),
    resultsDir: resolve(evalDir, "..", values["results-dir"]),
  };
}
