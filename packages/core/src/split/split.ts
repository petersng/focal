import type { Node } from "web-tree-sitter";
import type { FileDiff } from "../diff/parse.js";
import { detectLanguage, type Language } from "../lang/detect.js";
import { FUNCTION_NODES, symbolName } from "../lang/nodes.js";
import { getParser } from "../lang/parser.js";
import type { Complexity } from "../types.js";
import { measureComplexity } from "./complexity.js";
import { type Change, type Trivia, triviaClassifier } from "./trivia.js";

export const MAX_PARSE_BYTES = 1_000_000;
export const MAX_LINE_LENGTH = 10_000;
/** Changes at most this many lines apart share a fallback hunk. */
export const RUN_GAP = 3;

export interface RawHunk {
  file: string;
  startLine: number;
  endLine: number;
  symbol: string | null;
  parser: "tree-sitter" | "fallback";
  complexity: Complexity | null;
  /** New-file text of the hunk range. Input to analyzers and the LLM only. */
  text: string;
  /** Added lines and `-`-prefixed deleted lines, in line order. */
  changedText: string;
  /** Set when the change touches only comments or imports (tree-sitter parses only). Absent means code. */
  trivia?: Trivia;
}

/** Branch keywords, boolean operators and ternaries on a line. Over-counts (`?.`, prose) in the safe direction. */
const BRANCH_TOKEN = /\b(?:el)?if\b|\b(?:else\s+if|case|catch|for|while|switch|and|or)\b|&&|\|\||\?\?|\?/g;

/** A hunk before merging: its changes plus the function nodes it covers (outermost first), if any. */
interface Candidate {
  hunk: RawHunk;
  changes: Change[];
  fns: Node[];
}

/** Counts branch keywords and boolean operators on deleted changes. Linear per line. */
function countRemovedBranches(changes: Change[]): number {
  return changes.reduce((n, c) => (c.deleted ? n + (c.text.match(BRANCH_TOKEN)?.length ?? 0) : n), 0);
}

/** Orders changes by line, deletions before additions on the same line, matching diff order. */
function sortChanges(changes: Change[]): Change[] {
  return [...changes].sort((a, b) => a.line - b.line || Number(b.deleted) - Number(a.deleted));
}

function changesOf(diff: FileDiff): Change[] {
  const added = diff.addedLines.map((line, i) => ({ line, text: diff.addedText[i] ?? "", deleted: false }));
  const deleted = diff.deletions.map((d) => ({
    line: Math.max(d.anchorNewLine, 1),
    text: `-${d.text}`,
    deleted: true,
  }));
  return sortChanges([...deleted, ...added]);
}

function lineCandidates(file: string, changes: Change[], lines: string[]): Candidate[] {
  const runs: Change[][] = [];
  for (const c of changes) {
    const run = runs.at(-1);
    if (run && c.line - run.at(-1)!.line <= RUN_GAP) run.push(c);
    else runs.push([c]);
  }
  return runs.map((run) => {
    const startLine = run[0]!.line;
    const endLine = run.at(-1)!.line;
    const hunk: RawHunk = {
      file,
      startLine,
      endLine,
      symbol: null,
      parser: "fallback",
      complexity: null,
      text: lines.slice(startLine - 1, endLine).join("\n"),
      changedText: run.map((c) => c.text).join("\n"),
    };
    return { hunk, changes: run, fns: [] };
  });
}

function lineHunks(file: string, changes: Change[], lines: string[]): RawHunk[] {
  return lineCandidates(file, changes, lines).map((c) => c.hunk);
}

/** Folds every candidate lying within another's line range into the outermost one, rebuilding its changes. */
function mergeNested(candidates: Candidate[]): Candidate[] {
  const sorted = [...candidates].sort((a, b) => a.hunk.startLine - b.hunk.startLine || b.hunk.endLine - a.hunk.endLine);
  const merged: Candidate[] = [];
  for (const c of sorted) {
    const outer = merged.at(-1);
    if (outer && c.hunk.endLine <= outer.hunk.endLine) {
      outer.changes = sortChanges([...outer.changes, ...c.changes]);
      outer.fns = [...outer.fns, ...c.fns];
    } else merged.push({ ...c });
  }
  return merged;
}

/**
 * Complexity of a merged hunk: the highest cyclomatic and nesting of its functions, branches added
 * anywhere in them (counted once per top-level function) and branches removed over all changes.
 */
function complexityOf(fns: Node[], lang: Language, changes: Change[]): Complexity | null {
  if (fns.length === 0) return null;
  const added = new Set(changes.filter((c) => !c.deleted).map((c) => c.line));
  const contains = (a: Node, b: Node) => a.id !== b.id && a.startIndex <= b.startIndex && b.endIndex <= a.endIndex;
  const measured = fns.map((fn) => ({ fn, c: measureComplexity(fn, lang, added) }));
  return {
    cyclomatic: Math.max(...measured.map((m) => m.c.cyclomatic)),
    nesting: Math.max(...measured.map((m) => m.c.nesting)),
    // A function's measure already covers nested functions, so only top-level ones are summed.
    addedBranches: measured
      .filter((m) => !fns.some((other) => contains(other, m.fn)))
      .reduce((n, m) => n + m.c.addedBranches, 0),
    removedBranches: countRemovedBranches(changes),
  };
}

/** Innermost named function containing the line, so inline callbacks roll up into their parent. */
function enclosingFunction(fns: Node[], line: number): Node | null {
  const containing = fns
    .filter((fn) => line >= fn.startPosition.row + 1 && line <= fn.endPosition.row + 1)
    .sort((a, b) => b.startIndex - a.startIndex);
  return containing.find((fn) => symbolName(fn) !== null) ?? containing[0] ?? null;
}

/** Function-granularity hunks from a tree-sitter parse, or null when the parser returns no tree. */
async function treeHunks(
  path: string,
  content: string,
  lang: Language,
  changes: Change[],
  lines: string[],
): Promise<RawHunk[] | null> {
  const tree = (await getParser(lang)).parse(content);
  if (!tree) return null;
  try {
    const fns = tree.rootNode.descendantsOfType(FUNCTION_NODES[lang]).filter((n): n is Node => n !== null);

    const byFn = new Map<Node, Change[]>();
    const loose: Change[] = [];
    for (const c of changes) {
      const fn = enclosingFunction(fns, c.line);
      if (!fn) loose.push(c);
      else byFn.set(fn, [...(byFn.get(fn) ?? []), c]);
    }

    const fnCandidates = [...byFn].map(([fn, fnChanges]): Candidate => {
      const startLine = fn.startPosition.row + 1;
      const endLine = fn.endPosition.row + 1;
      const hunk: RawHunk = {
        file: path,
        startLine,
        endLine,
        symbol: symbolName(fn),
        parser: "tree-sitter",
        complexity: null,
        text: lines.slice(startLine - 1, endLine).join("\n"),
        changedText: "",
      };
      return { hunk, changes: fnChanges, fns: [fn] };
    });

    const triviaOf = triviaClassifier(tree.rootNode, lang, lines);
    return mergeNested([...lineCandidates(path, loose, lines), ...fnCandidates]).map(
      ({ hunk, changes: union, fns: merged }) => {
        const trivia = triviaOf(union);
        return {
          ...hunk,
          changedText: union.map((c) => c.text).join("\n"),
          // Comment and import lines carry no branches; the removed-branch regex would count a `?` in prose.
          complexity: hunk.parser === "tree-sitter" && !trivia ? complexityOf(merged, lang, union) : null,
          ...(trivia && { trivia }),
        };
      },
    );
  } finally {
    tree.delete();
  }
}

/**
 * Splits one file's changes into review hunks at function granularity.
 * Falls back to line hunks when the file is too large or minified, or when loading the grammar or parsing fails.
 * @param diff Parsed diff for the file.
 * @param content New-file content, or null when unavailable (deleted file, fetch failure).
 */
export async function splitFile(diff: FileDiff, content: string | null): Promise<RawHunk[]> {
  if (diff.binary || (diff.addedLines.length === 0 && diff.deletions.length === 0)) return [];

  if (diff.status === "deleted") {
    const changedText = diff.deletions.map((d) => `-${d.text}`).join("\n");
    return [
      {
        file: diff.path,
        startLine: 0,
        endLine: 0,
        symbol: null,
        parser: "fallback",
        complexity: null,
        text: changedText,
        changedText,
      },
    ];
  }

  const lines = content?.split(/\r?\n/) ?? [];
  const changes = changesOf(diff);
  const lang = detectLanguage(diff.path);
  const parseable =
    lang !== null &&
    content !== null &&
    Buffer.byteLength(content) <= MAX_PARSE_BYTES &&
    !lines.some((l) => l.length > MAX_LINE_LENGTH);
  if (!parseable) return lineHunks(diff.path, changes, lines);

  try {
    return (await treeHunks(diff.path, content, lang, changes, lines)) ?? lineHunks(diff.path, changes, lines);
  } catch {
    return lineHunks(diff.path, changes, lines);
  }
}
