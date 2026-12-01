import { isDocFile } from "./analyzers/doc-files.js";
import { defaultAnalyzers } from "./analyzers/index.js";
import type { Analyzer } from "./analyzers/types.js";
import { parseUnifiedDiff } from "./diff/parse.js";
import {
  type LlmClient,
  type LlmComment,
  type LlmExplanation,
  type LlmVerdict,
  LlmVerdictSchema,
} from "./llm/types.js";
import { type Policy, policyHash } from "./policy/load.js";
import { evaluateRules } from "./rules/evaluate.js";
import { fingerprint } from "./split/fingerprint.js";
import { type RawHunk, splitFile } from "./split/split.js";
import {
  type AgentComment,
  type ClassificationResult,
  ClassificationResultSchema,
  CORE_VERSION,
  type Degraded,
  type Explanation,
  type HunkResult,
  type LineRange,
  type Reason,
  type Signal,
  SIGNAL_LABELS,
  type Tier,
} from "./types.js";

const MAX_COMMENT_RANGES = 5;
const MAX_EXPLANATIONS = 4;

type HunkLines = Pick<RawHunk, "startLine" | "endLine">;

/** Keeps LLM line ranges inside the hunk, in order, since the model can cite lines it was not shown. */
function clampRanges(ranges: LineRange[], hunk: HunkLines): LineRange[] {
  return ranges
    .map((r) => ({
      start: Math.max(Math.min(r.start, r.end), hunk.startLine, 1),
      end: Math.min(Math.max(r.start, r.end), hunk.endLine),
    }))
    .filter((r) => r.start <= r.end)
    .sort((a, b) => a.start - b.start)
    .slice(0, MAX_COMMENT_RANGES);
}

/**
 * Keeps an LLM comment's line ranges inside its hunk. The comment's `line` is the first kept range's start,
 * or null when none is left.
 */
export function toAgentComment(c: LlmComment, hunk: HunkLines): AgentComment {
  const ranges = clampRanges(c.ranges, hunk);
  return { line: ranges[0]?.start ?? null, severity: c.severity, body: c.body, ranges };
}

/** Like `toAgentComment`, for an explanation of what a section of the hunk does. */
export function toExplanation(e: LlmExplanation, hunk: HunkLines): Explanation {
  const ranges = clampRanges(e.ranges, hunk);
  return { line: ranges[0]?.start ?? null, body: e.body, ranges };
}

export interface ClassifyInput {
  diff: string;
  headSha: string;
  prTitle: string;
  policy: Policy;
  /** Reads a file at the PR head. Returns null when it does not exist. */
  readFile: (path: string) => Promise<string | null>;
  /** Lists head files matching a glob. Optional; analyzers that need discovery skip it when absent. */
  findFiles?: (glob: string) => Promise<string[]>;
  /** null runs rules-only. */
  llm: LlmClient | null;
  analyzers?: Analyzer[];
  /** Stops the run when aborted: in-flight LLM calls are cancelled and `classify` rejects with the abort reason. */
  signal?: AbortSignal;
}

const LLM_CONCURRENCY = 4;

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

interface Analyzed {
  raw: RawHunk;
  signals: Signal[];
  floor: Tier;
  reasons: Reason[];
}

/**
 * Rules-only scoring of one hunk: analyzers, doc-file signal filtering, then policy rules.
 * Analyzers must already be prepared. Used by `classify`; not part of the public API.
 * @returns The rule floor as `tier`, the rule and analyzer reasons, and the signals found.
 */
export function scoreHunk(
  raw: RawHunk,
  analyzers: Analyzer[],
  policy: Policy,
): { tier: Tier; reasons: Reason[]; signals: Signal[] } {
  const docFile = isDocFile(raw.file);
  const signalsByAnalyzer = analyzers.map((a) => {
    const signals = a.analyze(raw);
    return { name: a.name, signals: docFile ? signals.filter((s) => s.kind === "secrets") : signals };
  });
  const signals = signalsByAnalyzer.flatMap((s) => s.signals);
  const { floor, reasons } = evaluateRules(raw, signals, policy);
  const analyzerReasons = signalsByAnalyzer.flatMap(({ name, signals }) =>
    signals.map((s): Reason => ({ source: `analyzer:${name}`, detail: `${SIGNAL_LABELS[s.kind]}: ${s.detail}` })),
  );
  return { tier: floor, reasons: [...reasons, ...analyzerReasons], signals };
}

/**
 * Classifies every hunk of a PR diff into tiers with reasons.
 * Rules set a floor; the LLM may only raise it. LLM failures degrade to rules-only and never throw.
 * @returns A validated `ClassificationResult` containing no source code.
 */
export async function classify(input: ClassifyInput): Promise<ClassificationResult> {
  const { policy, readFile, findFiles, signal } = input;
  const callOpts = signal ? { signal } : {};
  const llm = policy.llm.mode === "off" ? null : input.llm;
  const analyzers = input.analyzers ?? defaultAnalyzers();
  await Promise.all(analyzers.map(async (a) => a.prepare?.({ policy, readFile, ...(findFiles ? { findFiles } : {}) })));

  const raws: RawHunk[] = [];
  for (const file of parseUnifiedDiff(input.diff)) {
    signal?.throwIfAborted();
    const content = file.status === "deleted" || file.binary ? null : await readFile(file.path);
    raws.push(...(await splitFile(file, content)));
  }

  const analyzed: Analyzed[] = raws.map((raw) => {
    const { tier, reasons, signals } = scoreHunk(raw, analyzers, policy);
    return { raw, signals, floor: tier, reasons };
  });

  const degraded = new Set<Degraded>();
  if (!llm && policy.llm.mode !== "off") degraded.add("llm");

  const overLimit = analyzed.length > policy.llm.max_hunks;
  const wantsLlm = (a: Analyzed) => !overLimit || a.signals.length > 0 || a.floor <= 2;
  if (llm && !analyzed.every(wantsLlm)) degraded.add("llm_partial");

  let anySuccess = false;
  const verdicts = await mapLimit(analyzed, LLM_CONCURRENCY, async (a): Promise<LlmVerdict | null> => {
    if (!llm || !wantsLlm(a)) return null;
    signal?.throwIfAborted();
    try {
      // Custom clients are untrusted: an invalid verdict degrades like any other LLM failure.
      const v = LlmVerdictSchema.parse(
        await llm.classifyHunk({ hunk: a.raw, signals: a.signals, floor: a.floor, prTitle: input.prTitle }, callOpts),
      );
      anySuccess = true;
      return v;
    } catch {
      degraded.add("llm");
      return null;
    }
  });

  const hunks: HunkResult[] = analyzed.map((a, i) => {
    const v = verdicts[i] ?? null;
    const tier = (v ? Math.min(a.floor, v.tier) : a.floor) as Tier;
    const reasons =
      v && tier <= 2 && v.tier <= a.floor ? [...a.reasons, { source: "llm" as const, detail: v.reason }] : a.reasons;
    return {
      fingerprint: fingerprint(a.raw),
      file: a.raw.file,
      startLine: a.raw.startLine,
      endLine: a.raw.endLine,
      symbol: a.raw.symbol,
      parser: a.raw.parser,
      tier,
      reasons,
      signals: a.signals,
      complexity: a.raw.complexity,
      agentComments: v?.comments.slice(0, 5).map((c) => toAgentComment(c, a.raw)) ?? [],
      // Explanations help read code worth reviewing, so tier 3 hunks skip them even if the model sent some.
      explanations:
        tier <= 2 ? (v?.explanations.slice(0, MAX_EXPLANATIONS).map((e) => toExplanation(e, a.raw)) ?? []) : [],
    };
  });

  // An aborted call degrades like any LLM failure above, so check before reporting a result.
  signal?.throwIfAborted();
  let summary: string | null = null;
  if (llm && anySuccess) {
    try {
      const s: unknown = await llm.summarize(
        {
          prTitle: input.prTitle,
          hunks: hunks.map((h) => ({
            file: h.file,
            symbol: h.symbol,
            tier: h.tier,
            reasons: h.reasons.map((r) => r.detail),
          })),
        },
        callOpts,
      );
      summary = typeof s === "string" && s.trim() ? s : null;
    } catch {
      summary = null;
    }
  }
  signal?.throwIfAborted();

  return ClassificationResultSchema.parse({
    schemaVersion: 1,
    coreVersion: CORE_VERSION,
    policyHash: policyHash(policy),
    headSha: input.headSha,
    degraded: [...degraded],
    summary,
    hunks,
  });
}
