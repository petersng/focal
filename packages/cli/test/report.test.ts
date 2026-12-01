import type { ClassificationResult, HunkResult } from "@focal-review/core";
import { describe, expect, it } from "vitest";
import { formatJson, formatReport, sanitizeMultiline, useColor, type ReportInput } from "../src/report.js";

const hunk = (over: Partial<HunkResult>): HunkResult => ({
  fingerprint: "fp",
  file: "src/a.ts",
  startLine: 1,
  endLine: 5,
  symbol: null,
  parser: "tree-sitter",
  tier: 3,
  reasons: [],
  signals: [],
  complexity: null,
  agentComments: [],
  explanations: [],
  ...over,
});

const result = (hunks: HunkResult[], over: Partial<ClassificationResult> = {}): ClassificationResult => ({
  schemaVersion: 1,
  coreVersion: "0.1.0",
  policyHash: "h",
  headSha: "abc",
  degraded: [],
  summary: null,
  hunks,
  ...over,
});

const input = (r: ClassificationResult, title = "Add login"): ReportInput => ({
  target: { owner: "o", repo: "r", pr: 12, source: "arg" },
  pr: { title, url: "https://github.com/o/r/pull/12", headSha: "abc", baseSha: "def", changedFiles: 4 },
  result: r,
});

const full = result(
  [
    hunk({ file: "z.ts", startLine: 1, endLine: 2 }),
    hunk({ file: "a.ts", startLine: 30, endLine: 40 }),
    hunk({ file: "a.ts", startLine: 3, endLine: 4 }),
    hunk({
      file: "b.ts",
      startLine: 9,
      endLine: 12,
      tier: 2,
      symbol: "helper",
      reasons: [{ source: "rule", detail: "touches config" }],
    }),
    hunk({
      file: "auth.ts",
      startLine: 10,
      endLine: 20,
      tier: 1,
      symbol: "login",
      reasons: [
        { source: "rule", detail: "auth path" },
        { source: "llm", detail: "changes token check" },
      ],
      agentComments: [{ line: 12, severity: "concern", body: "Skips expiry check", ranges: [{ start: 12, end: 14 }] }],
    }),
  ],
  { degraded: ["llm"], summary: "Adds login." },
);

const evil = "\x1b[31mred\x1b]8;;http://evil\x07link\x1b]8;;\x1b\\ \x07bell\nnext";
const evilResult = result(
  [
    hunk({
      file: "f\x1b[2Jile.ts",
      tier: 1,
      reasons: [{ source: "llm", detail: evil }],
      agentComments: [{ line: null, severity: "info", body: evil, ranges: [] }],
    }),
  ],
  { summary: evil },
);

describe("formatReport", () => {
  it("renders the exact default report", () => {
    expect(formatReport(input(full), { color: false, verbose: false })).toBe(
      [
        "#12 Add login  (o/r)   1 T1 · 1 T2 · 3 T3   [degraded: llm]",
        "Summary: Adds login.",
        "",
        "TIER 1, needs your review",
        "  auth.ts:10-20  login()",
        "    why: auth path · changes token check",
        "    agent: [concern] lines 12-14: Skips expiry check",
        "TIER 2, worth a glance",
        "  b.ts:9-12  helper()",
        "    why: touches config",
        "TIER 3, trivial: 3 hunks (--verbose to list)",
      ].join("\n"),
    );
  });

  it("lists tier 3 hunks sorted by file then line when verbose", () => {
    const out = formatReport(input(full), { color: false, verbose: true });
    expect(out).toContain(["TIER 3, trivial: 3 hunks", "  a.ts:3-4", "  a.ts:30-40", "  z.ts:1-2"].join("\n"));
    expect(out).not.toContain("--verbose");
  });

  it("prints (deleted) for deleted-file hunks", () => {
    const out = formatReport(input(result([hunk({ file: "old.ts", startLine: 0, endLine: 0, tier: 1 })])), {
      color: false,
      verbose: false,
    });
    expect(out).toContain("  old.ts (deleted)");
  });

  it("says Low tier only when there is no T1 or T2", () => {
    const out = formatReport(input(result([hunk({})])), { color: false, verbose: false });
    expect(out).toContain("Low tier only");
    expect(out).not.toContain("TIER 1");
    expect(out).toContain("TIER 3, trivial: 1 hunk");
    expect(out).not.toContain("1 hunks");
  });

  it("says No reviewable changes. for an empty result", () => {
    expect(formatReport(input(result([])), { color: false, verbose: false })).toContain("No reviewable changes.");
  });

  it("uses ANSI colour only when enabled", () => {
    expect(formatReport(input(full), { color: true, verbose: false })).toContain("\x1b[31m");
    expect(formatReport(input(full), { color: false, verbose: true })).not.toContain("\x1b[");
  });

  it("strips escape sequences and control characters from untrusted text", () => {
    const out = formatReport(input(evilResult, evil), { color: false, verbose: false });
    expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
    expect(out).not.toContain("evil");
    expect(out).toContain("#12 redlink bell next  (o/r)");
    expect(out).toContain("file.ts");
    expect(out).toContain("agent: [info] redlink bell next");
  });

  it("strips bidi overrides and unicode line separators from filenames", () => {
    const file = "src/\u202Est.ts\u2066x\u2069\u2028y\u2029z";
    const out = formatReport(input(result([hunk({ file, tier: 1 })])), { color: false, verbose: false });
    expect(out).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u2028\u2029]/);
    expect(out).toContain("src/st.tsxyz:1-5");
  });

  it("pluralises the tier 3 count", () => {
    const two = formatReport(input(result([hunk({}), hunk({ file: "b.ts" })])), { color: false, verbose: false });
    expect(two).toContain("TIER 3, trivial: 2 hunks");
  });
});

describe("formatJson", () => {
  it("includes PR identity and the result", () => {
    const parsed = JSON.parse(formatJson(input(full))) as { hunks: unknown[] };
    expect(parsed).toMatchObject({ repo: "o/r", pr: 12, title: "Add login", url: "https://github.com/o/r/pull/12" });
    expect(parsed.hunks).toHaveLength(5);
    expect(formatJson(input(full))).not.toContain("\x1b");
  });

  it("never contains a raw escape byte, even for hostile input", () => {
    expect(formatJson(input(evilResult, evil))).not.toContain("\x1b");
  });
});

describe("sanitizeMultiline", () => {
  it("strips ANSI, C1, DEL and bidi characters but keeps newlines", () => {
    expect(sanitizeMultiline("a\x1b]0;PWNED\x07\x1b[2Jb\nc")).toBe("ab\nc");
    expect(sanitizeMultiline("x\x9b31my")).not.toContain("\x9b");
    expect(sanitizeMultiline("x\x7fy")).toBe("xy");
    expect(sanitizeMultiline("x\u202Ey\u2028z")).toBe("xyz");
  });
});

describe("useColor", () => {
  it("requires a TTY and no NO_COLOR", () => {
    expect(useColor({ isTTY: true }, {})).toBe(true);
    expect(useColor({ isTTY: true }, { NO_COLOR: "1" })).toBe(false);
    expect(useColor({ isTTY: false }, {})).toBe(false);
    expect(useColor({}, {})).toBe(false);
  });

  it("treats an empty NO_COLOR as unset", () => {
    expect(useColor({ isTTY: true }, { NO_COLOR: "" })).toBe(true);
  });
});
