import { structuredPatch } from "diff";
import type { OctokitLike } from "./source.js";

/** GitHub's file list for a PR stops at this many files. */
const MAX_LISTED_FILES = 3000;
const PER_PAGE = 100;
/** Local diffs that take longer than this are shown as a full rewrite of the file. */
const LOCAL_DIFF_TIMEOUT_MS = 1000;

/** Reads a UTF-8 file at a ref, or null when it cannot be read (see `GitHubSource.readFile`). */
export type ReadAt = (path: string, ref: string) => Promise<string | null>;

const BINARY = "binary";

interface Refs {
  mergeBase: string;
  head: string;
}

interface ListedFile {
  filename: string;
  status: string;
  previous_filename?: string;
  patch?: string;
}

const lines = (text: string): string[] => (text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/));

/** A unified hunk header. Like git, an empty side starts one line before the hunk. */
const hunkHeader = (oldStart: number, oldLines: number, newStart: number, newLines: number): string => {
  const range = (start: number, n: number) => `${n === 0 ? start - 1 : start},${n}`;
  return `@@ -${range(oldStart, oldLines)} +${range(newStart, newLines)} @@`;
};

/** One hunk that deletes every old line and adds every new one. Coarse, but it hides no change. */
function rewriteHunk(oldText: string, newText: string): string {
  const removed = lines(oldText);
  const added = lines(newText);
  return [
    hunkHeader(1, removed.length, 1, added.length),
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ].join("\n");
}

/**
 * Diffs a file GitHub listed without a patch (its diff was too large to include) from its merge-base and
 * head contents.
 * @returns The hunks, "binary" for files containing NUL bytes, or null when either side cannot be read.
 */
async function localPatch(file: ListedFile, oldPath: string, refs: Refs, read: ReadAt): Promise<string | null> {
  const [oldText, newText] = await Promise.all([
    file.status === "added" ? "" : read(oldPath, refs.mergeBase),
    file.status === "removed" ? "" : read(file.filename, refs.head),
  ]);
  if (oldText === null || newText === null) return null;
  if (oldText.includes("\0") || newText.includes("\0")) return BINARY;
  const patch = structuredPatch(oldPath, file.filename, oldText, newText, undefined, undefined, {
    context: 3,
    timeout: LOCAL_DIFF_TIMEOUT_MS,
  });
  if (!patch) return rewriteHunk(oldText, newText);
  return patch.hunks
    .map((h) => [hunkHeader(h.oldStart, h.oldLines, h.newStart, h.newLines), ...h.lines].join("\n"))
    .join("\n");
}

/** Formats one file as a `git diff` section, so the core parser reads it like GitHub's own diff. */
function section(file: ListedFile, oldPath: string, body: string): string {
  const { filename, status } = file;
  const header = [`diff --git a/${oldPath} b/${filename}`];
  if (status === "added") header.push("new file mode 100644");
  else if (status === "removed") header.push("deleted file mode 100644");
  else if (oldPath !== filename) header.push(`rename from ${oldPath}`, `rename to ${filename}`);
  const from = status === "added" ? "/dev/null" : `a/${oldPath}`;
  const to = status === "removed" ? "/dev/null" : `b/${filename}`;
  if (body === BINARY) return [...header, `Binary files ${from} and ${to} differ`].join("\n");
  return [...header, `--- ${from}`, `+++ ${to}`, ...(body ? [body] : [])].join("\n");
}

async function listPrFiles(octokit: OctokitLike, owner: string, repo: string, pr: number): Promise<ListedFile[]> {
  const files: ListedFile[] = [];
  for (let page = 1; page <= MAX_LISTED_FILES / PER_PAGE; page++) {
    const { data } = await octokit.rest.pulls.listFiles({ owner, repo, pull_number: pr, per_page: PER_PAGE, page });
    files.push(...data);
    if (data.length < PER_PAGE) break;
  }
  return files;
}

/**
 * Rebuilds a PR's unified diff from its file list, for PRs too large for GitHub's `.diff` media type.
 * Files GitHub lists without a patch are diffed locally against the merge base, as GitHub's diff is.
 * @param read Reads file contents; files it cannot read make the whole rebuild fail.
 * @returns The diff, or null when it would leave out a change: the PR has more than MAX_LISTED_FILES files,
 * or a file without a patch cannot be read (missing, over MAX_FILE_BYTES).
 */
export async function diffFromFiles(
  octokit: OctokitLike,
  owner: string,
  repo: string,
  pr: number,
  read: ReadAt,
): Promise<string | null> {
  const { data: pull } = await octokit.rest.pulls.get({ owner, repo, pull_number: pr });
  if (pull.changed_files > MAX_LISTED_FILES) return null;
  const files = await listPrFiles(octokit, owner, repo, pr);
  if (files.length < pull.changed_files) return null;

  let refs: Promise<Refs> | undefined;
  const diffRefs = (): Promise<Refs> =>
    (refs ??= octokit.rest.repos
      .compareCommitsWithBasehead({ owner, repo, basehead: `${pull.base.sha}...${pull.head.sha}`, per_page: 1 })
      .then(({ data }) => ({ mergeBase: data.merge_base_commit.sha, head: pull.head.sha })));

  const sections = await Promise.all(
    files.map(async (file) => {
      const oldPath = file.previous_filename ?? file.filename;
      const body = file.patch ?? (await localPatch(file, oldPath, await diffRefs(), read));
      return body === null ? null : section(file, oldPath, body);
    }),
  );
  if (sections.some((s) => s === null)) return null;
  return `${sections.join("\n")}\n`;
}
