import type { Node, Point } from "web-tree-sitter";
import type { Language } from "../lang/detect.js";
import { LINE_COMMENT, LINE_IMPORT, TRIVIA_NODES } from "../lang/nodes.js";

/** What a hunk's changed lines are when none of them is code: comments and blanks, or imports plus those. */
export type Trivia = "comment" | "import";

/** One changed line of a file diff. */
export interface Change {
  /** New-file line; for a deletion, the line just before where it used to be (at least 1). */
  line: number;
  /** Line text; deletions carry a leading `-`. */
  text: string;
  deleted: boolean;
}

interface Span {
  kind: Trivia | "string";
  start: Point;
  end: Point;
}

/**
 * Builds a classifier for one parsed file's hunks. Spans are indexed by row, so lookups stay linear in the file size.
 * @param root Root node of the new-file parse.
 * @param lang File language.
 * @param lines New-file lines.
 * @returns A function that returns "comment" when every changed line is a comment or blank, "import" when at least
 * one is an import and the rest are comments or blanks, otherwise undefined (the hunk changes code).
 */
export function triviaClassifier(
  root: Node,
  lang: Language,
  lines: string[],
): (changes: Change[]) => Trivia | undefined {
  const kinds = TRIVIA_NODES[lang];
  const rows = new Map<number, Span[]>();
  for (const n of root.descendantsOfType(Object.keys(kinds))) {
    if (!n) continue;
    const span: Span = { kind: kinds[n.type]!, start: n.startPosition, end: n.endPosition };
    // Single-line strings cannot enclose a deleted line, the only thing string spans are used for.
    if (span.kind === "string" && span.start.row === span.end.row) continue;
    for (let row = span.start.row; row <= span.end.row; row++) {
      const list = rows.get(row);
      if (list) list.push(span);
      else rows.set(row, [span]);
    }
  }

  /** Spans covering a position. Columns are UTF-8 byte offsets, as tree-sitter reports them. */
  const covering = (row: number, col: number) =>
    (rows.get(row) ?? []).filter(
      (s) => (row > s.start.row || col >= s.start.column) && (row < s.end.row || col < s.end.column),
    );

  const addedKind = (line: number): Trivia | "code" => {
    const row = line - 1;
    const text = lines[row] ?? "";
    const first = text.search(/\S/);
    if (first === -1) return "comment";
    const last = text.trimEnd().length - 1;
    const byteCol =
      Buffer.byteLength(text) === text.length ? (i: number) => i : (i: number) => Buffer.byteLength(text.slice(0, i));
    const atFirst = covering(row, byteCol(first));
    const atLast = covering(row, byteCol(last));
    // Same span at both ends, so `/* a */ code() /* b */` is not mistaken for a comment.
    if (atFirst.some((s) => s.kind === "comment" && atLast.includes(s))) return "comment";
    const imp = atFirst.find((s) => s.kind === "import");
    if (imp && atLast.some((s) => s === imp || (s.kind === "comment" && s.start.row === row))) return "import";
    return "code";
  };

  /** Deleted lines have no old tree: judge the text, then any span that still runs across where the line was. */
  const deletedKind = (text: string, anchor: number): Trivia | "code" => {
    const t = text.trim();
    if (t === "") return "comment";
    // Spans covering both the anchor line and the next one enclosed the deleted line.
    const enclosing = (rows.get(anchor - 1) ?? []).filter((s) => s.end.row >= anchor);
    if (enclosing.some((s) => s.kind === "string")) return "code";
    if (LINE_COMMENT[lang].test(t)) return "comment";
    if (LINE_IMPORT[lang].test(t)) return "import";
    if (enclosing.some((s) => s.kind === "comment")) return "comment";
    return enclosing.some((s) => s.kind === "import") ? "import" : "code";
  };

  return (changes) => {
    let sawImport = false;
    for (const c of changes) {
      const kind = c.deleted ? deletedKind(c.text.slice(1), c.line) : addedKind(c.line);
      if (kind === "code") return undefined;
      if (kind === "import") sawImport = true;
    }
    return sawImport ? "import" : "comment";
  };
}
