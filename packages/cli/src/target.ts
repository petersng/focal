import { REPO_PATTERN } from "@focal-review/github";
import { usage } from "./errors.js";

export interface Target {
  owner: string;
  repo: string;
  pr: number;
  source: "arg" | "env" | "git" | "config";
}

export interface TargetSources {
  prArg: string;
  repoFlag?: string;
  env: Record<string, string | undefined>;
  /** URL of the current checkout's `origin` remote, or null. */
  gitOrigin: () => Promise<string | null>;
  /** `defaultRepo` from the user config, or null. */
  configRepo: () => Promise<string | null>;
}

/**
 * Parses `123`, `owner/repo#123` or a GitHub PR URL.
 * @throws CliError (exit 1) on anything else.
 */
export function parsePrArg(arg: string): { repo: string | null; pr: number } {
  const url = arg.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?$/);
  const short = arg.match(/^([^#\s]+)#(\d+)$/);
  const bare = arg.match(/^(\d+)$/);
  const repo = url?.[1] ?? short?.[1] ?? null;
  const num = Number(url?.[2] ?? short?.[2] ?? bare?.[1]);
  if (!Number.isSafeInteger(num) || num <= 0 || (repo !== null && !REPO_PATTERN.test(repo))) {
    throw usage(`Invalid PR "${arg}". Use 123, owner/repo#123 or a GitHub PR URL.`);
  }
  return { repo, pr: num };
}

/**
 * Extracts `owner/repo` from a github.com remote URL (SSH, ssh://, HTTPS).
 * @returns null for non-GitHub or unparseable URLs.
 */
export function parseRemoteUrl(url: string): string | null {
  const m = url
    .trim()
    .match(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/);
  return m && REPO_PATTERN.test(m[1]!) ? m[1]! : null;
}

const toTarget = (repo: string, pr: number, source: Target["source"]): Target => {
  const [owner, name] = repo.split("/") as [string, string];
  return { owner, repo: name, pr, source };
};

/**
 * Resolves which repo and PR to check. First match wins: arg/--repo, FOCAL_REPO, git origin, config.
 * @throws CliError (exit 1) on conflicts, invalid values, or when nothing resolves.
 */
export async function resolveTarget(s: TargetSources): Promise<Target> {
  const { repo: argRepo, pr } = parsePrArg(s.prArg);
  if (s.repoFlag !== undefined && !REPO_PATTERN.test(s.repoFlag)) throw usage(`Invalid --repo "${s.repoFlag}".`);
  if (argRepo && s.repoFlag && argRepo !== s.repoFlag) {
    throw usage(`--repo ${s.repoFlag} conflicts with ${argRepo} in the PR argument.`);
  }
  const explicit = argRepo ?? s.repoFlag;
  if (explicit) return toTarget(explicit, pr, "arg");

  const envRepo = s.env.FOCAL_REPO?.trim();
  if (envRepo) {
    if (!REPO_PATTERN.test(envRepo)) throw usage(`Invalid FOCAL_REPO "${envRepo}". Expected owner/repo.`);
    return toTarget(envRepo, pr, "env");
  }

  const origin = await s.gitOrigin();
  const gitRepo = origin ? parseRemoteUrl(origin) : null;
  if (gitRepo) return toTarget(gitRepo, pr, "git");

  const configRepo = await s.configRepo();
  if (configRepo) return toTarget(configRepo, pr, "config");

  throw usage(
    "Could not tell which repo to check. Pass owner/repo#N or --repo, set FOCAL_REPO, run inside a GitHub checkout (origin remote), or set defaultRepo in the focal config file.",
  );
}
