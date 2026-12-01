import { describe, expect, it, vi } from "vitest";
import { classify, toAgentComment, toExplanation } from "../src/classify.js";
import { AgentCommentSchema, HunkResultSchema } from "../src/types.js";
import type { LlmClient, LlmVerdict } from "../src/llm/types.js";
import { LlmUnavailableError } from "../src/llm/types.js";
import { loadPolicy } from "../src/policy/load.js";
import { formatPatch } from "./fixtures.js";

const files: Record<string, string> = {
  "src/users/export.ts": `export function exportUsers(users: User[]) {\n  return users.map((u) => [u.name, u.ssn].join(","));\n}\n`,
  "src/util.ts": `export function add(a: number, b: number) {\n  return a + b;\n}\n`,
  "prisma/schema.prisma": `model User {\n  id Int @id\n  /// @pii\n  ssn String\n  name String\n}\n`,
};

const diff = `diff --git a/src/users/export.ts b/src/users/export.ts
--- a/src/users/export.ts
+++ b/src/users/export.ts
@@ -1,3 +1,3 @@
 export function exportUsers(users: User[]) {
-  return users.map((u) => u.name);
+  return users.map((u) => [u.name, u.ssn].join(","));
 }
diff --git a/src/util.ts b/src/util.ts
--- a/src/util.ts
+++ b/src/util.ts
@@ -1,3 +1,3 @@
 export function add(a: number, b: number) {
-  return a+b;
+  return a + b;
 }
`;

const base = {
  diff,
  headSha: "abc123",
  prTitle: "Export users",
  policy: loadPolicy(null),
  readFile: async (p: string) => files[p] ?? null,
};

const llm = (tier: 1 | 2 | 3): LlmClient => ({
  classifyHunk: vi.fn(async () => ({ tier, reason: "llm says", comments: [] })),
  summarize: vi.fn(async () => "Adds SSN to CSV export."),
});

describe("classify", () => {
  it("floors PII hunks at T1 and leaves trivial hunks at T3 (rules only)", async () => {
    const r = await classify({ ...base, llm: null });
    expect(r.hunks.map((h) => [h.file, h.symbol, h.tier])).toEqual([
      ["src/users/export.ts", "exportUsers", 1],
      ["src/util.ts", "add", 3],
    ]);
    expect(r.hunks[0]!.reasons).toContainEqual({
      source: "analyzer:prisma",
      detail: "Touches personal data: User.ssn",
    });
    expect(r.degraded).toEqual(["llm"]);
    expect(r.summary).toBeNull();
    expect(JSON.stringify(r)).not.toContain("u.ssn");
  });

  it("does not degrade when mode is off", async () => {
    const r = await classify({ ...base, policy: loadPolicy("version: 1\nllm: { mode: off }"), llm: null });
    expect(r.degraded).toEqual([]);
  });

  it("never lets the LLM lower a tier", async () => {
    const r = await classify({ ...base, llm: llm(3) });
    expect(r.hunks[0]!.tier).toBe(1);
  });

  it("lets the LLM raise a tier and records its reason", async () => {
    const r = await classify({ ...base, llm: llm(2) });
    expect(r.hunks[1]!.tier).toBe(2);
    expect(r.hunks[1]!.reasons).toContainEqual({ source: "llm", detail: "llm says" });
    expect(r.summary).toBe("Adds SSN to CSV export.");
  });

  it("keeps up to 4 explanations inside the hunk, only for tier 1 and 2", async () => {
    const explanation = (start: number, end: number) => ({ body: `lines ${start}-${end}`, ranges: [{ start, end }] });
    const client: LlmClient = {
      classifyHunk: vi.fn(async () => ({
        tier: 3 as const,
        reason: "r",
        comments: [],
        explanations: [explanation(2, 9), explanation(1, 1), explanation(3, 3), explanation(2, 2), explanation(1, 2)],
      })),
      summarize: vi.fn(async () => "s"),
    };
    const [risky, trivial] = (await classify({ ...base, llm: client })).hunks;
    expect(risky!.tier).toBe(1);
    expect(risky!.explanations).toHaveLength(4);
    expect(risky!.explanations[0]).toEqual({ line: 2, body: "lines 2-9", ranges: [{ start: 2, end: 3 }] });
    expect(trivial!.tier).toBe(3);
    expect(trivial!.explanations).toEqual([]);
  });

  it("degrades to rules-only when the LLM fails", async () => {
    const failing: LlmClient = {
      classifyHunk: async () => {
        throw new LlmUnavailableError("refusal");
      },
      summarize: async () => "x",
    };
    const r = await classify({ ...base, llm: failing });
    expect(r.hunks.map((h) => h.tier)).toEqual([1, 3]);
    expect(r.degraded).toEqual(["llm"]);
    expect(r.summary).toBeNull();
  });

  it("only sends risky hunks to the LLM above max_hunks", async () => {
    const client = llm(3);
    const policy = loadPolicy("version: 1\nllm: { max_hunks: 1 }");
    const r = await classify({ ...base, policy, llm: client });
    expect(client.classifyHunk).toHaveBeenCalledTimes(1);
    expect(r.degraded).toEqual(["llm_partial"]);
  });

  describe("partial policy files", () => {
    const keyDiff = `diff --git a/src/config.ts b/src/config.ts
--- a/src/config.ts
+++ b/src/config.ts
@@ -1,1 +1,1 @@
-export const key = "";
+export const key = "AKIAABCDEFGHIJKLMNOP";
`;
    const run = (yaml: string) =>
      classify({ ...base, diff: keyDiff, readFile: async () => null, policy: loadPolicy(yaml), llm: null });

    it("keeps default signal rules when the file omits tiers", async () => {
      expect((await run("version: 1")).hunks.map((h) => h.tier)).toEqual([1]);
      expect((await run("version: 1\nllm: { mode: off }")).hunks.map((h) => h.tier)).toEqual([1]);
    });

    it("keeps default signal rules when the file only defines T3", async () => {
      expect((await run(`version: 1\ntiers:\n  3:\n    paths: ["**/*.test.ts"]`)).hunks.map((h) => h.tier)).toEqual([
        1,
      ]);
    });

    it("lets an explicit empty T1 opt out of signal rules", async () => {
      expect((await run("version: 1\ntiers:\n  1:\n    signals: []")).hunks.map((h) => h.tier)).toEqual([3]);
    });
  });

  describe("untrusted LlmClient output", () => {
    const client = (verdict: unknown, summary: unknown = "ok"): LlmClient => ({
      classifyHunk: async () => verdict as LlmVerdict,
      summarize: async () => summary as string,
    });

    it.each([
      ["a tier outside 1-3", { tier: 0, reason: "x", comments: [] }],
      ["missing comments", { tier: 1, reason: "x" }],
      ["a non-object verdict", "tier 1"],
    ])("degrades to rules-only on %s", async (_, verdict) => {
      const r = await classify({ ...base, llm: client(verdict) });
      expect(r.hunks.map((h) => h.tier)).toEqual([1, 3]);
      expect(r.hunks.flatMap((h) => h.agentComments)).toEqual([]);
      expect(r.degraded).toEqual(["llm"]);
    });

    it.each([
      ["a non-string", 42],
      ["an empty string", ""],
      ["a blank string", "  "],
    ])("drops a summary that is %s", async (_, summary) => {
      const r = await classify({ ...base, llm: client({ tier: 3, reason: "x", comments: [] }, summary) });
      expect(r.summary).toBeNull();
    });
  });

  it("never calls a passed client when llm.mode is off", async () => {
    const client = llm(1);
    const r = await classify({ ...base, policy: loadPolicy("version: 1\nllm: { mode: off }"), llm: client });
    expect(client.classifyHunk).not.toHaveBeenCalled();
    expect(client.summarize).not.toHaveBeenCalled();
    expect(r.degraded).toEqual([]);
    expect(r.hunks.map((h) => h.tier)).toEqual([1, 3]);
  });

  it("does not report llm_partial when no hunk was skipped above max_hunks", async () => {
    const client = llm(3);
    const policy = loadPolicy(`version: 1\ntiers:\n  2:\n    paths: ["src/**"]\nllm: { max_hunks: 1 }`);
    const r = await classify({ ...base, policy, llm: client });
    expect(client.classifyHunk).toHaveBeenCalledTimes(2);
    expect(r.degraded).toEqual([]);
  });

  it("classifies a PR with a malformed schema.prisma and keeps schema edits at T1", async () => {
    const schemaDiff = `diff --git a/prisma/schema.prisma b/prisma/schema.prisma
--- a/prisma/schema.prisma
+++ b/prisma/schema.prisma
@@ -1,2 +1,2 @@
 model User {
-  name String
+  name String (
`;
    const broken = `model User {\n  name String (\n}\n`;
    const r = await classify({
      ...base,
      diff: schemaDiff,
      readFile: async (p) => (p === "prisma/schema.prisma" ? broken : null),
      llm: null,
    });
    expect(r.hunks.map((h) => h.tier)).toEqual([1]);
    expect(r.hunks[0]!.signals).toEqual([{ kind: "pii_access", detail: "schema unparseable" }]);
  });

  it("finds a secret in a format-patch diff with a preamble", async () => {
    const r = await classify({ ...base, diff: formatPatch, readFile: async () => null, llm: null });
    expect(r.hunks.map((h) => [h.file, h.tier])).toEqual([["src/config.ts", 1]]);
  });

  describe("doc files", () => {
    const docDiff = (file: string, line: string) =>
      `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,2 +1,2 @@\n # Title\n-old\n+${line}\n`;
    const run = (file: string, line: string) =>
      classify({ ...base, diff: docDiff(file, line), readFile: async () => `# Title\n${line}\n`, llm: null });

    it("drops non-secret signals and their reasons", async () => {
      const r = await run("docs/partner-api.md", "Clients must authorize each request with a token.");
      expect(r.hunks[0]!.signals).toEqual([]);
      expect(r.hunks[0]!.tier).toBe(3);
      expect(r.hunks[0]!.reasons.filter((x) => x.source.startsWith("analyzer:"))).toEqual([]);
    });

    it("keeps secrets in docs at T1 without echoing the key", async () => {
      const r = await run("README.md", "export AWS_KEY=AKIAABCDEFGHIJKLMNOP");
      expect(r.hunks[0]!.tier).toBe(1);
      expect(r.hunks[0]!.signals.map((s) => s.kind)).toEqual(["secrets"]);
      expect(JSON.stringify(r)).not.toContain("AKIAABCDEFGHIJKLMNOP");
    });

    it("keeps code signals in requirements.txt and .mdx files", async () => {
      const req = await run("requirements.txt", "bcrypt==4.1.2");
      expect(req.hunks[0]!.signals.map((s) => s.kind)).toContain("crypto");
      const mdx = await run("pages/a.mdx", "export const getServerSideProps = requireAuth(async () => ({}))");
      expect(mdx.hunks[0]!.signals.map((s) => s.kind)).toContain("auth_change");
    });
  });
});

describe("classify with an abort signal", () => {
  it("stops calling the LLM and rejects once aborted", async () => {
    const controller = new AbortController();
    const classifyHunk = vi.fn(async (_input: unknown, opts?: { signal?: AbortSignal }) => {
      expect(opts?.signal).toBe(controller.signal);
      controller.abort(new Error("deadline"));
      throw new LlmUnavailableError("aborted");
    });
    const summarize = vi.fn(async () => "s");
    const run = classify({ ...base, llm: { classifyHunk, summarize }, signal: controller.signal });
    await expect(run).rejects.toThrow("deadline");
    expect(classifyHunk).toHaveBeenCalledTimes(1);
    expect(summarize).not.toHaveBeenCalled();
  });

  it("makes no LLM calls when already aborted", async () => {
    const client = llm(2);
    const signal = AbortSignal.abort(new Error("gone"));
    await expect(classify({ ...base, llm: client, signal })).rejects.toThrow("gone");
    expect(client.classifyHunk).not.toHaveBeenCalled();
  });
});

describe("toAgentComment", () => {
  const hunk = { startLine: 10, endLine: 20 };
  const comment = (ranges: Array<{ start: number; end: number }>) => ({
    severity: "warning" as const,
    body: "b",
    ranges,
  });

  it("keeps ranges inside the hunk, swapped ends fixed, in order, and places the comment at the first", () => {
    expect(
      toAgentComment(
        comment([
          { start: 18, end: 25 },
          { start: 14, end: 12 },
          { start: 1, end: 5 },
        ]),
        hunk,
      ),
    ).toEqual({
      line: 12,
      severity: "warning",
      body: "b",
      ranges: [
        { start: 12, end: 14 },
        { start: 18, end: 20 },
      ],
    });
  });

  it("leaves a comment unplaced when no range is inside the hunk", () => {
    expect(toAgentComment(comment([{ start: 30, end: 31 }]), hunk)).toMatchObject({ line: null, ranges: [] });
    expect(toAgentComment(comment([]), hunk)).toMatchObject({ line: null, ranges: [] });
  });

  it("keeps at most 5 ranges", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ start: 10 + i, end: 10 + i }));
    expect(toAgentComment(comment(many), hunk).ranges).toHaveLength(5);
  });
});

describe("toExplanation", () => {
  it("keeps ranges inside the hunk and places the explanation at the first", () => {
    const hunk = { startLine: 10, endLine: 20 };
    expect(toExplanation({ body: "b", ranges: [{ start: 18, end: 25 }] }, hunk)).toEqual({
      line: 18,
      body: "b",
      ranges: [{ start: 18, end: 20 }],
    });
    expect(toExplanation({ body: "b", ranges: [{ start: 1, end: 2 }] }, hunk)).toMatchObject({
      line: null,
      ranges: [],
    });
  });
});

describe("stored comments", () => {
  it("read results saved before comments had ranges", () => {
    const old = { line: 3, severity: "info", body: "b" };
    expect(AgentCommentSchema.parse(old)).toEqual({ ...old, ranges: [] });
  });

  it("read hunks saved before explanations existed", () => {
    const old = {
      fingerprint: "f",
      file: "a.ts",
      startLine: 1,
      endLine: 2,
      symbol: null,
      parser: "fallback",
      tier: 2,
      reasons: [],
      signals: [],
      complexity: null,
      agentComments: [],
    };
    expect(HunkResultSchema.parse(old).explanations).toEqual([]);
  });
});
