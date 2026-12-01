import type { Octokit } from "@octokit/rest";
import { diffFromFiles } from "./files-diff.js";

/** The slice of Octokit used to read GitHub, so tests can inject a fake. */
export type OctokitLike = Pick<Octokit, "rest">;

/** Files larger than this many bytes are treated as absent. */
export const MAX_FILE_BYTES = 1_000_000;

const DEFAULT_CONCURRENCY = 8;

/** Pull request metadata needed to classify it. */
export interface PrInfo {
  title: string;
  url: string;
  headSha: string;
  baseSha: string;
  changedFiles: number;
}

/** Read access to a pull request and the repository files at a given ref. */
export interface GitHubSource {
  /** Fetches PR metadata. */
  getPr(owner: string, repo: string, pr: number): Promise<PrInfo>;
  /**
   * Fetches the unified diff of the PR. When GitHub refuses a diff this large, rebuilds it from the PR's
   * file list, and rethrows GitHub's error if that would leave out a change.
   */
  getDiff(owner: string, repo: string, pr: number): Promise<string>;
  /**
   * Reads a UTF-8 file at `ref`. Resolves to null when the file is missing, a directory,
   * a symlink, a submodule, not base64 encoded or larger than MAX_FILE_BYTES. Other errors propagate.
   */
  readFile(owner: string, repo: string, path: string, ref: string): Promise<string | null>;
  /**
   * Lists the paths of all files (blobs) in the repository tree at `ref`. Truncated trees
   * return the entries GitHub listed. Errors propagate.
   */
  listFiles(owner: string, repo: string, ref: string): Promise<string[]>;
}

interface FileContent {
  type?: string;
  size?: number;
  content?: string;
  encoding?: string;
}

/** HTTP status of an Octokit error, or undefined for network and other errors. */
export const statusOf = (err: unknown): number | undefined =>
  typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : undefined;

/** GitHub answers 406 (sometimes 422) when a PR diff exceeds its own size limits. */
export const isDiffLimitStatus = (status: number | undefined): boolean => status === 406 || status === 422;

/** Creates a limiter that runs at most `limit` tasks at once, releasing on success and failure. */
function createLimiter(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/**
 * Wraps an Octokit instance as a GitHubSource. File reads are cached per `owner/repo:ref:path` and tree listings per `owner/repo:ref`
 * (concurrent reads share one request; failures are evicted) and at most
 * `opts.concurrency` (default 8) content requests are in flight.
 */
export function createGitHub(octokit: OctokitLike, opts: { concurrency?: number } = {}): GitHubSource {
  const limit = createLimiter(Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY));
  const cache = new Map<string, Promise<string | null>>();
  const treeCache = new Map<string, Promise<string[]>>();

  const fetchFile = async (owner: string, repo: string, path: string, ref: string): Promise<string | null> => {
    try {
      const { data } = await octokit.rest.repos.getContent({ owner, repo, path, ref });
      if (Array.isArray(data)) return null;
      const file = data as FileContent;
      if (
        file.type !== "file" ||
        typeof file.size !== "number" ||
        file.size > MAX_FILE_BYTES ||
        file.encoding !== "base64" ||
        typeof file.content !== "string"
      ) {
        return null;
      }
      return Buffer.from(file.content, "base64").toString("utf8");
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw err;
    }
  };

  const fetchTree = async (owner: string, repo: string, ref: string): Promise<string[]> => {
    const { data } = await octokit.rest.git.getTree({ owner, repo, tree_sha: ref, recursive: "true" });
    return data.tree.flatMap((entry) => (entry.type === "blob" && entry.path ? [entry.path] : []));
  };

  const source: GitHubSource = {
    async getPr(owner, repo, pr) {
      const { data } = await octokit.rest.pulls.get({ owner, repo, pull_number: pr });
      return {
        title: data.title,
        url: data.html_url,
        headSha: data.head.sha,
        baseSha: data.base.sha,
        changedFiles: data.changed_files,
      };
    },
    async getDiff(owner, repo, pr) {
      try {
        const { data } = await octokit.rest.pulls.get({
          owner,
          repo,
          pull_number: pr,
          mediaType: { format: "diff" },
        });
        return data as unknown as string;
      } catch (err) {
        if (!isDiffLimitStatus(statusOf(err))) throw err;
        const rebuilt = await diffFromFiles(octokit, owner, repo, pr, (path, ref) =>
          source.readFile(owner, repo, path, ref),
        );
        if (rebuilt === null) throw err;
        return rebuilt;
      }
    },
    readFile(owner, repo, path, ref) {
      const key = `${owner}/${repo}:${ref}:${path}`;
      const cached = cache.get(key);
      if (cached) return cached;
      const pending = limit(() => fetchFile(owner, repo, path, ref));
      cache.set(key, pending);
      pending.catch(() => cache.delete(key));
      return pending;
    },
    listFiles(owner, repo, ref) {
      const key = `${owner}/${repo}:${ref}`;
      const cached = treeCache.get(key);
      if (cached) return cached;
      const pending = limit(() => fetchTree(owner, repo, ref));
      treeCache.set(key, pending);
      pending.catch(() => treeCache.delete(key));
      return pending;
    },
  };
  return source;
}
