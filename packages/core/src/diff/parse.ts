import parseDiff from "parse-diff";

export type FileStatus = "added" | "modified" | "deleted" | "renamed";

/** A removed line, anchored to the new-file line just before where it used to be. */
export interface Deletion {
  oldLine: number;
  anchorNewLine: number;
  text: string;
}

export interface FileDiff {
  path: string;
  oldPath: string | null;
  status: FileStatus;
  binary: boolean;
  addedLines: number[];
  /** Content of each added line (without the leading `+`), parallel to `addedLines`. */
  addedText: string[];
  deletions: Deletion[];
  patch: string;
}

const stripPrefix = (p: string | undefined) => (p && p !== "/dev/null" ? p.replace(/^[ab]\//, "") : null);

/**
 * Parses a unified git diff into per-file change sets.
 * @param diff Output of `git diff` or the GitHub `.diff` media type.
 * @returns One entry per file in the diff, in diff order.
 */
export function parseUnifiedDiff(diff: string): FileDiff[] {
  // Drop any preamble (git format-patch, git show) and parse each file section on its own,
  // so every file is paired with its own header and binary marker.
  const start = diff.search(/^diff --git /m);
  const sections = start === -1 ? [diff] : diff.slice(start).split(/^(?=diff --git )/m);
  return sections.flatMap((section) => parseDiff(section).map((file) => toFileDiff(file, section)));
}

function toFileDiff(file: parseDiff.File, section: string): FileDiff {
  const newPath = stripPrefix(file.to);
  const oldPath = stripPrefix(file.from);
  const binary = /^Binary files /m.test(section);
  const status: FileStatus = file.deleted
    ? "deleted"
    : file.new
      ? "added"
      : oldPath && newPath && oldPath !== newPath
        ? "renamed"
        : "modified";

  const addedLines: number[] = [];
  const addedText: string[] = [];
  const deletions: Deletion[] = [];
  for (const chunk of file.chunks) {
    let lastNewLine = Math.max(chunk.newStart - 1, 0);
    for (const change of chunk.changes) {
      if (change.content.startsWith("\\")) continue;
      if (change.type === "add") {
        addedLines.push(change.ln);
        addedText.push(change.content.slice(1));
        lastNewLine = change.ln;
      } else if (change.type === "del") {
        deletions.push({ oldLine: change.ln, anchorNewLine: lastNewLine, text: change.content.slice(1) });
      } else {
        lastNewLine = change.ln2;
      }
    }
  }

  return {
    path: (newPath ?? oldPath)!,
    oldPath: status === "renamed" ? oldPath : null,
    status,
    binary,
    addedLines,
    addedText,
    deletions,
    patch: section,
  };
}
