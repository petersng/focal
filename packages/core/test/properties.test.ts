import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { genericAnalyzer } from "../src/analyzers/generic.js";
import { classify } from "../src/classify.js";
import { parseUnifiedDiff } from "../src/diff/parse.js";
import { LlmUnavailableError, type LlmClient } from "../src/llm/types.js";
import { loadPolicy } from "../src/policy/load.js";
import { RUN_GAP, splitFile, type RawHunk } from "../src/split/split.js";
import { ClassificationResultSchema } from "../src/types.js";
import { fcRuns } from "../../../test/fast-check-setup.js";
import { arbDiffCase, arbDiffText, expectedAddedLines } from "./arbitraries.js";

/** Slow properties (tree-sitter, classify) run a third of the global run count, which FOCAL_FC_RUNS scales. */
const slowRuns = { numRuns: Math.max(1, Math.floor(fcRuns / 3)) };

describe("parseUnifiedDiff properties", () => {
  it("never throws on arbitrary text", () => {
    fc.assert(fc.property(arbDiffText, (text) => void parseUnifiedDiff(text)));
  });

  it("reports exactly the added lines of a well-formed diff", () => {
    fc.assert(
      fc.property(arbDiffCase, ({ items, diff, crlf }) => {
        const cr = crlf ? "\r" : "";
        const [file] = parseUnifiedDiff(diff);
        expect(file).toBeDefined();
        expect(file!.addedLines.length).toBe(file!.addedText.length);
        expect(file!.addedLines).toEqual(expectedAddedLines(items));
        expect(file!.addedText).toEqual(items.filter((i) => i.kind === "add").map((i) => i.text + cr));
        expect(file!.deletions.map((d) => d.text)).toEqual(
          items.filter((i) => i.kind === "del").map((i) => i.text + cr),
        );
        const newLineCount = items.filter((i) => i.kind !== "del").length;
        for (const n of file!.addedLines) {
          expect(n).toBeGreaterThanOrEqual(1);
          expect(n).toBeLessThanOrEqual(newLineCount);
        }
      }),
    );
  });
});

describe("splitFile properties", () => {
  it.each([
    ["with content", false],
    ["with null content", true],
  ])("puts every change in exactly one non-overlapping hunk (%s)", async (_name, nullContent) => {
    await fc.assert(
      fc.asyncProperty(arbDiffCase, async ({ content, diff }) => {
        const [file] = parseUnifiedDiff(diff);
        const hunks = await splitFile(file!, nullContent ? null : content);

        const sorted = [...hunks].sort((a, b) => a.startLine - b.startLine);
        sorted
          .slice(1)
          .forEach((h, i) =>
            expect(h.startLine, `${diff}\n${JSON.stringify(sorted)}`).toBeGreaterThan(sorted[i]!.endLine),
          );

        for (const line of file!.addedLines) {
          expect(
            hunks.filter((h) => h.startLine <= line && line <= h.endLine),
            `line ${line}`,
          ).toHaveLength(1);
        }
        const changedLines = hunks.flatMap((h) => h.changedText.split("\n"));
        expect(changedLines).toHaveLength(file!.addedLines.length + file!.deletions.length);
        // Every added and deleted line carries a unique marker, so each must appear exactly once.
        for (const text of file!.addedText)
          expect(
            changedLines.filter((l) => l === text),
            text,
          ).toHaveLength(1);
        for (const d of file!.deletions)
          expect(
            changedLines.filter((l) => l === `-${d.text}`),
            d.text,
          ).toHaveLength(1);
      }),
      slowRuns,
    );
  });
});

describe("splitFile fallback properties", () => {
  it(`groups changes at most ${RUN_GAP} lines apart into one hunk`, async () => {
    await fc.assert(
      fc.asyncProperty(arbDiffCase, async ({ diff }) => {
        const [file] = parseUnifiedDiff(diff);
        const hunks = await splitFile(file!, null);
        const hunkAt = (line: number) => hunks.findIndex((h) => h.startLine <= line && line <= h.endLine);
        const lines = [...new Set([...file!.addedLines, ...file!.deletions.map((d) => Math.max(d.anchorNewLine, 1))])];
        lines.sort((a, b) => a - b);
        lines.slice(1).forEach((line, i) => {
          const prev = lines[i]!;
          if (line - prev <= RUN_GAP) expect(hunkAt(line), `lines ${prev} and ${line}\n${diff}`).toBe(hunkAt(prev));
        });
      }),
    );
  });
});

describe("classify properties", () => {
  const policy = loadPolicy(null);
  const verdict = (tier: unknown) => ({ tier, reason: "r", comments: [] });
  // Behaviours a custom LLM client may exhibit; the pick is keyed by hunk so it is stable under concurrency.
  const behaviours: ((hunk: RawHunk) => unknown)[] = [
    () => verdict(1),
    () => verdict(2),
    () => verdict(3),
    () => {
      throw new LlmUnavailableError("down");
    },
    () => {
      throw new Error("boom");
    },
    () => ({ tier: 0, reason: "r", comments: [] }),
    () => ({ tier: 2 }),
    () => verdict(1.5),
    () => null,
    () => "tier 1",
  ];
  // Behaviours whose result is rejected or never arrives, so the hunk must keep its rules-only tier.
  const failing = new Set([3, 4, 5, 6, 7, 8, 9]);
  const fakeLlm = (picks: number[]): LlmClient => ({
    classifyHunk: async ({ hunk }) => behaviours[picks[hunk.startLine % picks.length]!]!(hunk) as never,
    summarize: async () => {
      if (picks[0]! % 2) throw new Error("summary failed");
      return "summary";
    },
  });

  it("never lowers a rules-only tier, never throws and satisfies the schema", async () => {
    await fc.assert(
      fc.asyncProperty(
        arbDiffCase,
        fc.array(fc.nat({ max: behaviours.length - 1 }), { minLength: 1, maxLength: 8 }),
        async ({ path, content, diff }, picks) => {
          const input = {
            diff,
            headSha: "abc",
            prTitle: "t",
            policy,
            readFile: async (p: string) => (p === path ? content : null),
          };
          const rulesOnly = await classify({ ...input, llm: null });
          const withLlm = await classify({ ...input, llm: fakeLlm(picks) });

          expect(ClassificationResultSchema.safeParse(withLlm).success).toBe(true);
          expect(withLlm.hunks.map((h) => h.fingerprint)).toEqual(rulesOnly.hunks.map((h) => h.fingerprint));
          withLlm.hunks.forEach((h, i) => {
            const rulesTier = rulesOnly.hunks[i]!.tier;
            expect(h.tier).toBeLessThanOrEqual(rulesTier);
            if (failing.has(picks[h.startLine % picks.length]!)) expect(h.tier).toBe(rulesTier);
          });
        },
      ),
      slowRuns,
    );
  });
});

describe("generic analyzer secrets", () => {
  const alnum = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const chars = (alphabet: string, min: number, max = min) =>
    fc.array(fc.constantFrom(...alphabet), { minLength: min, maxLength: max }).map((c) => c.join(""));

  const arbKey = fc.oneof(
    chars("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", 16).map((s) => `AKIA${s}`),
    chars(alnum, 36, 50).map((s) => `ghp_${s}`),
    chars(alnum, 16, 30).map((s) => `sk_live_${s}`),
    chars(alnum + "-", 10, 30).map((s) => `xoxb-${s}`),
  );
  const arbIdent = chars(alnum + "_", 0, 12);
  const arbKeyword = fc.constantFrom("api_key", "apiKey", "API-KEY", "secret", "password", "passwd", "token", "TOKEN");
  const arbValue = chars(alnum, 8, 20);

  /** Credential assignments in code, JSON and env forms, with the key glued to identifiers or used as the value. */
  const arbLine = fc
    .tuple(arbKey, arbIdent, arbIdent, arbKeyword, arbValue, fc.constantFrom("code", "colon", "json", "env", "plain"))
    .map(([key, pre, post, kw, value, form]) => {
      const name = `${pre}${key}${post}${kw}`;
      switch (form) {
        case "code":
          return { key, line: `const ${name} = "${value}";` };
        case "colon":
          return { key, line: `  ${name}: '${value}',` };
        case "json":
          return { key, line: `{"${name}": "${key}"}` };
        case "env":
          return { key, line: `${kw.toUpperCase()}=${key}` };
        case "plain":
          return { key, line: `${kw} = "${pre}${key}${post}"` };
      }
    });

  it("never names an assigned variable with more than 3 digits", () => {
    const arbName = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,31}$/);
    fc.assert(
      fc.property(arbName, arbKeyword, arbValue, (ident, kw, value) => {
        const name = `${ident}${kw}`;
        const line = `const ${name} = "${value}";`;
        const signals = genericAnalyzer.analyze({ file: "src/x.ts", changedText: line } as RawHunk);
        const detail = signals.find((s) => s.kind === "secrets")?.detail;
        expect(detail, line).toBeDefined();
        if ((name.match(/\d/g)?.length ?? 0) > 3) expect(detail, line).toBe(`hardcoded credential: ${kw}`);
      }),
    );
  });

  it("never echoes 12 consecutive characters of a key in a reason", () => {
    fc.assert(
      fc.property(arbLine, ({ key, line }) => {
        const hunk = { file: "src/x.ts", changedText: line } as RawHunk;
        const signals = genericAnalyzer.analyze(hunk);
        expect(
          signals.map((s) => s.kind),
          line,
        ).toContain("secrets");
        const details = signals.map((s) => `${s.kind}: ${s.detail}`);
        for (let i = 0; i + 12 <= key.length; i++) {
          for (const d of details) expect(d, line).not.toContain(key.slice(i, i + 12));
        }
      }),
    );
  });
});
