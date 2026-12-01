import fc from "fast-check";

export type ItemKind = "ctx" | "add" | "del" | "gap";

/** One line of a file's history: unchanged in a hunk, added, deleted, or unchanged outside any hunk. */
export interface Item {
  kind: ItemKind;
  text: string;
}

export interface DiffCase {
  path: string;
  items: Item[];
  /** New-file content (context, gap and added lines). */
  content: string;
  /** Unified diff text built from `items`. */
  diff: string;
  /** Whether the file uses CRLF line endings (diff content lines then end with a CR; headers stay LF). */
  crlf: boolean;
  /** Whether the diff carries a `\ No newline at end of file` marker. */
  noEol: boolean;
}

const STATEMENTS = [
  "return x;",
  "const a = x + 1;",
  "console.log(a);",
  "throw new Error('bad');",
  "await save(a);",
  "const k = process.env.KEY;",
  "// note",
  "",
];
const CONDITIONS = ["x > 1", "!x", "x && y", "a || b", "x === 3"];

const arbStatement = fc.constantFrom(...STATEMENTS).map((s) => `  ${s}`);
const arbIf = fc
  .tuple(fc.constantFrom(...CONDITIONS), fc.array(arbStatement, { minLength: 1, maxLength: 2 }))
  .map(([cond, body]) => [`  if (${cond}) {`, ...body.map((l) => `  ${l}`), "  }"]);

const arbCallback = fc
  .tuple(fc.constantFrom(...CONDITIONS), arbStatement)
  .map(([cond, stmt]) => ["  items.forEach((x) => {", `    if (${cond}) {`, `  ${stmt}`, "    }", "  });"]);

/** A small TypeScript function with a few statements, ifs and sometimes a nested arrow callback. */
const arbFunction = fc
  .tuple(
    fc.nat({ max: 99 }),
    fc.array(
      fc.oneof(
        arbStatement.map((l) => [l]),
        arbIf,
        arbCallback,
      ),
      { minLength: 1, maxLength: 4 },
    ),
  )
  .map(([n, parts]) => [`function f${n}(x: number, y: number) {`, ...parts.flat(), "}"]);

/** Lines of a small TS file: a few functions, sometimes separated by blank lines. */
export const arbTsLines: fc.Arbitrary<string[]> = fc
  .array(arbFunction, { minLength: 1, maxLength: 4 })
  .map((fns) => fns.flatMap((lines) => [...lines, ""]));

const arbNewLine = fc.oneof(arbStatement, fc.constantFrom("  if (x) {", "  }", "function g() {", "}", "  else {"));

const arbKind = fc.constantFrom<ItemKind>("ctx", "ctx", "gap", "gap", "gap", "del", "add");

/** Turns file lines into diff items: each line gets a kind, and may be preceded by an added line. */
function toItems(lines: string[]): fc.Arbitrary<Item[]> {
  const perLine = fc.array(fc.record({ kind: arbKind, insert: fc.option(arbNewLine, { nil: null }) }), {
    minLength: lines.length,
    maxLength: lines.length,
  });
  // Unique suffixes let tests count how often each added or deleted line shows up.
  return perLine.map((choices) =>
    choices.flatMap(({ kind, insert }, i): Item[] => [
      ...(insert === null ? [] : [{ kind: "add" as const, text: `${insert} // a${i}` }]),
      // The original line itself takes its kind (it may be added, deleted, context or outside the diff).
      { kind, text: `${lines[i]!} // u${i}` },
    ]),
  );
}

/**
 * Builds a unified diff: only runs of ctx/add/del items containing a change become hunks.
 * @param noEol Adds a `\ No newline at end of file` marker after the last hunk line.
 * @param crlf Ends every content line with a CR, like git does for CRLF files; headers stay LF.
 */
export function buildDiff(path: string, items: Item[], noEol = false, crlf = false): string {
  const out = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`];
  let oldLine = 1;
  let newLine = 1;
  let hunk: Item[] = [];
  let hunkOld = 0;
  let hunkNew = 0;
  let lastHunkEnd = out.length;

  const flush = () => {
    if (hunk.some((i) => i.kind !== "ctx")) {
      const prefix = { ctx: " ", add: "+", del: "-", gap: "" };
      out.push(
        `@@ -${hunkOld},${hunk.filter((i) => i.kind !== "add").length} +${hunkNew},${hunk.filter((i) => i.kind !== "del").length} @@`,
      );
      out.push(...hunk.map((i) => prefix[i.kind] + i.text + (crlf ? "\r" : "")));
      lastHunkEnd = out.length;
    }
    hunk = [];
  };

  for (const item of items) {
    if (item.kind === "gap") flush();
    else if (hunk.length === 0) {
      hunkOld = oldLine;
      hunkNew = newLine;
    }
    if (item.kind !== "gap") hunk.push(item);
    if (item.kind !== "add") oldLine++;
    if (item.kind !== "del") newLine++;
  }
  flush();
  if (noEol) out.splice(lastHunkEnd, 0, "\\ No newline at end of file");
  return out.join("\n") + "\n";
}

/** A TS file and a well-formed unified diff against its previous version. */
export const arbDiffCase: fc.Arbitrary<DiffCase> = fc
  .tuple(
    arbTsLines.chain(toItems),
    fc.constantFrom("src/a.ts", "src/auth/b.ts", "lib/c.js"),
    fc.boolean(),
    fc.boolean(),
  )
  .filter(([items]) => items.some((i) => i.kind === "add" || i.kind === "del"))
  .map(([items, path, crlf, noEol]) => {
    const eol = crlf ? "\r\n" : "\n";
    const lines = items.filter((i) => i.kind !== "del").map((i) => i.text);
    return {
      path,
      items,
      content: lines.join(eol) + (noEol ? "" : eol),
      diff: buildDiff(path, items, noEol, crlf),
      crlf,
      noEol,
    };
  });

/** Added-line numbers (1-based, new file) that the diff of `items` should report. */
export function expectedAddedLines(items: Item[]): number[] {
  const lines: number[] = [];
  let newLine = 0;
  for (const item of items) {
    if (item.kind === "del") continue;
    newLine++;
    if (item.kind === "add") lines.push(newLine);
  }
  return lines;
}

const DIFF_TOKENS = [
  "diff --git a/x.ts b/x.ts",
  "--- a/x.ts",
  "+++ b/x.ts",
  "@@ -1,2 +1,3 @@",
  "@@",
  "+",
  "-",
  " ",
  "\\ No newline",
  "Binary files",
  "\n",
  "\r\n",
];

/** Arbitrary text, including soups of diff syntax fragments. */
export const arbDiffText: fc.Arbitrary<string> = fc.oneof(
  fc.string({ unit: "binary", maxLength: 2000 }),
  fc
    .array(fc.oneof(fc.constantFrom(...DIFF_TOKENS), fc.string({ maxLength: 20 })), { maxLength: 80 })
    .map((parts) => parts.join("")),
);
