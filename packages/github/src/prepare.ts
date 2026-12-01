import { createHash } from "node:crypto";
import { loadPolicy, PolicyError, policyHash, type Policy } from "@focal-review/core";
import picomatch from "picomatch";
import type { GitHubSource, PrInfo } from "./source.js";

/** Policy file read from the base branch. */
export const POLICY_PATH = ".focal.yml";

/** A parsed repo policy, or its error. Invalid policies still get a stable hash so jobs can be keyed. */
export type RepoPolicy = { ok: true; policy: Policy; hash: string } | { ok: false; error: string; hash: string };

/**
 * Parses `.focal.yml` text. Null (no file) gives the default policy.
 * @returns The policy and its hash, or the PolicyError message and `invalid-<sha256 prefix of the text>`.
 * @throws Anything other than PolicyError.
 */
export function parseRepoPolicy(text: string | null): RepoPolicy {
  try {
    const policy = loadPolicy(text);
    return { ok: true, policy, hash: policyHash(policy) };
  } catch (err) {
    if (!(err instanceof PolicyError)) throw err;
    const digest = createHash("sha256")
      .update(text ?? "")
      .digest("hex")
      .slice(0, 16);
    return { ok: false, error: err.message, hash: `invalid-${digest}` };
  }
}

export interface PrepareOptions {
  /** Policy text to use instead of the base branch's `.focal.yml`. */
  readPolicy?: (pr: PrInfo) => Promise<string | null>;
  /** Called once when listing head files fails; discovery then returns []. */
  onDiscoveryError?: () => void;
  /** Once aborted, no further GitHub reads start and they reject with the abort reason. */
  signal?: AbortSignal;
}

/** Everything `classify` needs for one PR, read through one GitHubSource. */
export interface PreparedPr {
  pr: PrInfo;
  diff: string;
  policy: Policy;
  /** Reads a file at the PR head. */
  readFile(path: string): Promise<string | null>;
  /** Lists head files matching a glob; [] when the tree cannot be listed. */
  findFiles(glob: string): Promise<string[]>;
}

/**
 * Fetches a PR, its diff and its policy (from the base SHA, so a PR cannot weaken its own review).
 * Shared by `focal check` and the server worker so both classify identically.
 * @throws PolicyError for an invalid policy; GitHub request errors as thrown by Octokit; the abort reason
 * once `opts.signal` is aborted.
 */
export async function preparePr(
  github: GitHubSource,
  owner: string,
  repo: string,
  number: number,
  opts: PrepareOptions = {},
): Promise<PreparedPr> {
  const { signal } = opts;
  signal?.throwIfAborted();
  const [pr, diff] = await Promise.all([github.getPr(owner, repo, number), github.getDiff(owner, repo, number)]);
  signal?.throwIfAborted();
  const text = opts.readPolicy
    ? await opts.readPolicy(pr)
    : await github.readFile(owner, repo, POLICY_PATH, pr.baseSha);
  const parsed = parseRepoPolicy(text);
  if (!parsed.ok) throw new PolicyError(parsed.error);
  let warned = false;
  return {
    pr,
    diff,
    policy: parsed.policy,
    readFile: async (path) => {
      signal?.throwIfAborted();
      return github.readFile(owner, repo, path, pr.headSha);
    },
    findFiles: async (glob) => {
      signal?.throwIfAborted();
      const matches = picomatch(glob, { dot: true });
      return github.listFiles(owner, repo, pr.headSha).then(
        (paths) => paths.filter((p) => matches(p)),
        () => {
          if (!warned) opts.onDiscoveryError?.();
          warned = true;
          return [];
        },
      );
    },
  };
}
