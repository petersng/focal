import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { defaultAnalyzers } from "../src/analyzers/index.js";
import type { Analyzer } from "../src/analyzers/types.js";
import { scoreHunk } from "../src/classify.js";
import { parseUnifiedDiff } from "../src/diff/parse.js";
import { loadPolicy, type Policy } from "../src/policy/load.js";
import { splitFile, type RawHunk } from "../src/split/split.js";
import { loadCorpus } from "../eval/corpus.js";

const CORPUS_DIR = fileURLToPath(new URL("../eval/corpus", import.meta.url));

interface Row {
  label: string;
  raw: RawHunk;
  policy: Policy;
  analyzers: Analyzer[];
  defaultPolicy: Policy;
  defaultAnalyzers: Analyzer[];
}

const defaultPolicy = loadPolicy(null);

async function prepared(policy: Policy, readFile: (p: string) => Promise<string | null>): Promise<Analyzer[]> {
  const analyzers = defaultAnalyzers();
  await Promise.all(analyzers.map(async (a) => a.prepare?.({ policy, readFile })));
  return analyzers;
}

async function loadRows(): Promise<Row[]> {
  const rows: Row[] = [];
  for (const c of await loadCorpus(CORPUS_DIR)) {
    const policy = loadPolicy(c.policyText);
    const analyzers = await prepared(policy, c.readFile);
    const defaults = await prepared(defaultPolicy, c.readFile);
    for (const file of parseUnifiedDiff(c.diff)) {
      const content = file.status === "deleted" || file.binary ? null : await c.readFile(file.path);
      for (const raw of await splitFile(file, content)) {
        rows.push({
          label: `${c.name} | ${raw.file} | ${raw.symbol ?? "(no symbol)"}`,
          raw,
          policy,
          analyzers,
          defaultPolicy,
          defaultAnalyzers: defaults,
        });
      }
    }
  }
  return rows;
}

const rows = await loadRows();
const cases = rows.map((r) => [r.label, r] as const);

const score = (r: Row, raw: RawHunk) => scoreHunk(raw, r.analyzers, r.policy);
const scoreDefault = (r: Row, raw: RawHunk) => scoreHunk(raw, r.defaultAnalyzers, r.defaultPolicy);
const withChanged = (raw: RawHunk, changedText: string, text = raw.text): RawHunk => ({ ...raw, changedText, text });
const mapLines = (s: string, f: (line: string) => string) => s.split("\n").map(f).join("\n");

const KEYWORDS = new Set(
  "const let var function return if else for while do switch case break continue new this typeof await async import export from default class extends true false null undefined try catch finally throw in of as void delete interface type enum string number boolean any".split(
    " ",
  ),
);

/** First identifier in changedText that no reason detail mentions and that is not a keyword. */
function pickIdentifier(raw: RawHunk, details: string): string | undefined {
  const tokens = raw.changedText.match(/\b[A-Za-z_$][\w$]*\b/g) ?? [];
  return tokens.find((t) => !KEYWORDS.has(t) && !t.startsWith("-") && !details.includes(t));
}

describe("metamorphic relations over the public corpus", () => {
  it("loads corpus hunks", () => {
    expect(rows.length).toBeGreaterThan(0);
  });

  it.each(cases)("1. a comment-only line never changes the tier: %s", (_l, r) => {
    const before = score(r, r.raw).tier;
    const after = score(r, withChanged(r.raw, `${r.raw.changedText}\n// note`, `${r.raw.text}\n// note`)).tier;
    expect(after, `${r.label} | relation 1 (add comment line): tier ${before} -> ${after}`).toBe(before);
  });

  it.each(cases)("2. trailing whitespace never changes the tier: %s", (_l, r) => {
    const pad = (line: string) => `${line}  \t`;
    const before = score(r, r.raw).tier;
    const after = score(r, withChanged(r.raw, mapLines(r.raw.changedText, pad), mapLines(r.raw.text, pad))).tier;
    expect(after, `${r.label} | relation 2 (trailing whitespace): tier ${before} -> ${after}`).toBe(before);
  });

  /** The identifier relation 3 renames in a hunk, or undefined when every identifier is mentioned or a keyword. */
  const renameTarget = (r: Row) =>
    pickIdentifier(
      r.raw,
      score(r, r.raw)
        .reasons.map((x) => x.detail)
        .join("\n"),
    );

  it.each(cases)("3. renaming an unmentioned identifier never changes the tier: %s", (_l, r) => {
    const before = score(r, r.raw).tier;
    const id = renameTarget(r);
    if (!id) return;
    const re = new RegExp(`\\b${id.replace(/\$/g, "\\$")}\\b`, "g");
    const rename = (s: string) => s.replace(re, `${id}Value`);
    const after = score(r, withChanged(r.raw, rename(r.raw.changedText), rename(r.raw.text))).tier;
    expect(after, `${r.label} | relation 3 (rename ${id} -> ${id}Value): tier ${before} -> ${after}`).toBe(before);
  });

  it("3. renames at least one hunk", () => {
    const renamed = rows.filter((r) => renameTarget(r) !== undefined).length;
    expect(renamed, `relation 3 skipped ${rows.length - renamed} of ${rows.length} hunks`).toBeGreaterThan(0);
  });

  const T1_LINES = [
    'const k = "AKIAABCDEFGHIJKLMNOP";',
    "if (!requireAuth(req)) return;",
    "logger.info({ ip: req.ip });",
    "await prisma.$queryRawUnsafe(sql);",
    'createHmac("sha256", key);',
  ];
  const lineCases = rows.flatMap((r) => T1_LINES.map((line) => [`${r.label} | ${line}`, r, line] as const));

  it.each(lineCases)("4. appending a sensitive line makes the hunk T1: %s", (_l, r, line) => {
    const after = scoreDefault(r, withChanged(r.raw, `${r.raw.changedText}\n${line}`, `${r.raw.text}\n${line}`)).tier;
    expect(after, `${r.label} | relation 4 (append \`${line}\`): tier ${after}`).toBe(1);
  });

  it.each(cases)("5. moving the file to docs/x.md keeps secrets T1 and drops other signals: %s", (_l, r) => {
    const before = scoreDefault(r, r.raw);
    const moved = scoreDefault(r, { ...r.raw, file: "docs/x.md" });
    const label = `${r.label} | relation 5 (move to docs/x.md)`;
    expect(
      moved.signals.filter((s) => s.kind !== "secrets"),
      label,
    ).toEqual([]);
    if (before.signals.some((s) => s.kind === "secrets")) expect(moved.tier, label).toBe(1);

    const withSecret = `${r.raw.changedText}\n${T1_LINES[0]}`;
    const secret = scoreDefault(r, {
      ...withChanged(r.raw, withSecret, `${r.raw.text}\n${T1_LINES[0]}`),
      file: "docs/x.md",
    });
    expect(secret.tier, `${label} with appended secret`).toBe(1);
  });
});
