import parseDiff from "parse-diff";

/** One rendered diff row. `gap` separates diff chunks; `more` replaces rows past the cap. */
export interface DiffRow {
  kind: "add" | "del" | "context" | "gap" | "more";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export const MAX_HUNK_ROWS = 2000;
export const CONTEXT_LINES = 3;

/** Parses unified diff text into per-file hunks. */
export const parseDiffText = (text: string): parseDiff.File[] => parseDiff(text);

const stripPrefix = (p: string | undefined) => (p && p !== "/dev/null" ? p.replace(/^[ab]\//, "") : null);

/**
 * The diff rows for one classified hunk: changes whose new line (for deletions, the new line just before them,
 * at least 1, as core anchors them) falls in the hunk's range, plus up to CONTEXT_LINES rows either side.
 * Deletions directly before the first matching row are included, so a replacement keeps its removed lines
 * (anchored at startLine - 1) next to its additions. A startLine of 0 (a deleted file) maps the whole file.
 */
export function mapHunkDiff(
  files: parseDiff.File[],
  hunk: { file: string; startLine: number; endLine: number },
): DiffRow[] {
  const file = files.find((f) => (stripPrefix(f.to) ?? stripPrefix(f.from)) === hunk.file);
  if (!file) return [];
  const wholeFile = hunk.startLine === 0;
  const inRange = (line: number) => wholeFile || (line >= hunk.startLine && line <= hunk.endLine);
  const all: Array<{ row: DiffRow; hit: boolean }> = [];
  for (const chunk of file.chunks) {
    if (all.length) all.push({ row: { kind: "gap", oldLine: null, newLine: null, text: "..." }, hit: false });
    let lastNew = chunk.newStart - 1;
    for (const ch of chunk.changes) {
      const text = ch.content.slice(1);
      if (ch.content.startsWith("\\")) continue;
      if (ch.type === "add") {
        lastNew = ch.ln;
        all.push({ row: { kind: "add", oldLine: null, newLine: ch.ln, text }, hit: inRange(ch.ln) });
      } else if (ch.type === "del") {
        all.push({ row: { kind: "del", oldLine: ch.ln, newLine: null, text }, hit: inRange(Math.max(lastNew, 1)) });
      } else {
        lastNew = ch.ln2;
        all.push({ row: { kind: "context", oldLine: ch.ln1, newLine: ch.ln2, text }, hit: wholeFile });
      }
    }
  }
  const hits = all.flatMap((x, i) => (x.hit ? [i] : []));
  if (!hits.length) return [];
  let first = hits[0]!;
  const last = hits.at(-1)!;
  while (all[first - 1]?.row.kind === "del") first--;
  let from = Math.max(0, first - CONTEXT_LINES);
  let to = Math.min(all.length - 1, last + CONTEXT_LINES);
  while (all[from]!.row.kind === "gap") from++;
  while (all[to]!.row.kind === "gap") to--;
  const rows = all.slice(from, to + 1).map((x) => x.row);
  if (rows.length <= MAX_HUNK_ROWS) return rows;
  const rest = rows.length - MAX_HUNK_ROWS;
  return [
    ...rows.slice(0, MAX_HUNK_ROWS),
    { kind: "more", oldLine: null, newLine: null, text: `... ${rest} more lines` },
  ];
}
