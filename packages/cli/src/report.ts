import type { ClassificationResult, HunkResult, LineRange } from "@focal-review/core";
import type { PrInfo } from "@focal-review/github";
import type { Target } from "./target.js";

export interface ReportInput {
  target: Target;
  pr: PrInfo;
  result: ClassificationResult;
}

export interface ReportOptions {
  color: boolean;
  verbose: boolean;
}

const ESC = "\x1b";
// OSC sequences, CSI sequences, then any other two-byte escape.
const ANSI = new RegExp(
  `${ESC}\\][^\\x07${ESC}]*(?:\\x07|${ESC}\\\\)?|${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}[@-Z\\\\-_]`,
  "g",
);
const LINE_BREAKS = /[\t\r\n]+/g;
// DEL, C1, bidi overrides and isolates, and Unicode line/paragraph separators.
const UNSAFE = "\\x7f-\\x9f\\u202a-\\u202e\\u2066-\\u2069\\u2028\\u2029";
const CONTROL = new RegExp(`[\\x00-\\x1f${UNSAFE}]`, "g");
const CONTROL_EXCEPT_NEWLINE = new RegExp(`[\\x00-\\x09\\x0b-\\x1f${UNSAFE}]`, "g");

/**
 * Strips escape sequences and control characters from untrusted text; line breaks become spaces.
 * @param text Untrusted single-line text, e.g. a value read from a repo's `.focal.yml`.
 */
export function clean(text: string): string {
  return text.replace(ANSI, "").replace(LINE_BREAKS, " ").replace(CONTROL, "");
}

/**
 * Strips escape sequences, control, C1, DEL and bidi characters from untrusted text like
 * the report does, but keeps `\n` so multi-line messages survive. Tabs become spaces.
 * @param text Untrusted text, e.g. an error message echoing repo content.
 */
export function sanitizeMultiline(text: string): string {
  return text.replace(ANSI, "").replace(/\t/g, " ").replace(CONTROL_EXCEPT_NEWLINE, "");
}

/**
 * Whether to colour output: the stream is a TTY and `NO_COLOR` is unset or empty.
 * @param stream Output stream to check.
 * @param env Environment variables.
 */
export function useColor(stream: { isTTY?: boolean }, env: Record<string, string | undefined>): boolean {
  return stream.isTTY === true && !env.NO_COLOR;
}

function painter(enabled: boolean) {
  const wrap = (code: number) => (s: string) => (enabled ? `${ESC}[${code}m${s}${ESC}[0m` : s);
  return { red: wrap(31), green: wrap(32), yellow: wrap(33), dim: wrap(2) };
}

const byLocation = (a: HunkResult, b: HunkResult) =>
  a.file < b.file ? -1 : a.file > b.file ? 1 : a.startLine - b.startLine;

/** `line 12` or `lines 12-14, 20`. */
const linesLabel = (ranges: LineRange[]) =>
  `${ranges.length === 1 && ranges[0]!.start === ranges[0]!.end ? "line" : "lines"} ${ranges
    .map((r) => (r.start === r.end ? `${r.start}` : `${r.start}-${r.end}`))
    .join(", ")}`;

function formatHunk(h: HunkResult, paint: ReturnType<typeof painter>): string[] {
  const file = clean(h.file);
  const where = h.startLine === 0 ? `${file} (deleted)` : `${file}:${h.startLine}-${h.endLine}`;
  const lines = [`  ${where}${h.symbol ? `  ${clean(h.symbol)}()` : ""}`];
  if (h.reasons.length > 0) {
    lines.push(`    ${paint.dim("why:")} ${h.reasons.map((r) => clean(r.detail)).join(" · ")}`);
  }
  for (const c of h.agentComments) {
    const at = c.ranges.length ? ` ${linesLabel(c.ranges)}:` : "";
    lines.push(`    ${paint.dim("agent:")} [${c.severity}]${at} ${clean(c.body)}`);
  }
  return lines;
}

/**
 * Renders the tiered, human-readable report.
 * All PR and LLM supplied text is sanitised so it cannot inject terminal escape codes.
 * @param input Target, PR metadata and classification result.
 * @param opts `color` enables ANSI colours; `verbose` lists tier 3 hunks.
 * @returns The report without a trailing newline.
 */
export function formatReport({ target, pr, result }: ReportInput, opts: ReportOptions): string {
  const paint = painter(opts.color);
  const tier = (n: 1 | 2 | 3) => result.hunks.filter((h) => h.tier === n).sort(byLocation);
  const [t1, t2, t3] = [tier(1), tier(2), tier(3)];

  const degraded = result.degraded.length > 0 ? `   [degraded: ${result.degraded.join(", ")}]` : "";
  const counts = `${t1.length} T1 · ${t2.length} T2 · ${t3.length} T3`;
  const lines = [`#${target.pr} ${clean(pr.title)}  (${target.owner}/${target.repo})   ${counts}${degraded}`];
  if (result.summary) lines.push(`Summary: ${clean(result.summary)}`);

  if (result.hunks.length === 0) {
    lines.push("", "No reviewable changes.");
    return lines.join("\n");
  }
  lines.push("");

  if (t1.length === 0 && t2.length === 0) lines.push(paint.green("Low tier only"));
  if (t1.length > 0) lines.push(paint.red("TIER 1, needs your review"), ...t1.flatMap((h) => formatHunk(h, paint)));
  if (t2.length > 0) lines.push(paint.yellow("TIER 2, worth a glance"), ...t2.flatMap((h) => formatHunk(h, paint)));
  if (t3.length > 0) {
    lines.push(
      `TIER 3, trivial: ${t3.length} ${t3.length === 1 ? "hunk" : "hunks"}${opts.verbose ? "" : " (--verbose to list)"}`,
    );
    if (opts.verbose) lines.push(...t3.flatMap((h) => formatHunk(h, paint)));
  }
  return lines.join("\n");
}

/**
 * Renders the machine-readable report: PR identity followed by the full classification result.
 * Never contains ANSI codes.
 * @param input Target, PR metadata and classification result.
 */
export function formatJson({ target, pr, result }: ReportInput): string {
  return JSON.stringify(
    { repo: `${target.owner}/${target.repo}`, pr: target.pr, title: pr.title, url: pr.url, ...result },
    null,
    2,
  );
}
