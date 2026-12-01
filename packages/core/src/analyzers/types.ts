import type { Policy } from "../policy/load.js";
import type { RawHunk } from "../split/split.js";
import type { Signal } from "../types.js";

export interface AnalyzerContext {
  policy: Policy;
  /** Reads a file at the PR head. Returns null when it does not exist. */
  readFile: (path: string) => Promise<string | null>;
  /** Lists head files matching a glob, e.g. to find schemas in a monorepo. Absent when the caller cannot list files. */
  findFiles?: (glob: string) => Promise<string[]>;
}

/** A deterministic detector that turns hunks into signals. */
export interface Analyzer {
  name: string;
  /** Optional one-time setup per PR, e.g. reading a schema file. */
  prepare?(ctx: AnalyzerContext): Promise<void>;
  analyze(hunk: RawHunk): Signal[];
}
