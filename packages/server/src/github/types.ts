import type { GitHubSource } from "@focal-review/github";
import { HttpError } from "../errors.js";
import type { UserTokens } from "../store/users.js";
export type { UserTokens } from "../store/users.js";
/** The signed-in GitHub account. */
export interface GitHubUser {
  id: number;
  login: string;
  avatarUrl: string;
}
/** A GitHub App installation visible to the user. */
export interface Installation {
  id: number;
  account: string;
}
/** Owner and name of a repository. */
export interface RepoRef {
  owner: string;
  name: string;
}
/** Pull request fields shown in lists. */
export interface PullSummary {
  number: number;
  title: string;
  author: string;
  draft: boolean;
  updatedAt: string;
  headSha: string;
  url: string;
}
/** Pull request with base commit and lifecycle state. */
export interface PullDetail extends PullSummary {
  baseSha: string;
  state: "open" | "closed";
  merged: boolean;
}
/** An inline review comment left on a PR on GitHub. */
export interface ReviewComment {
  id: number;
  path: string;
  /** Line on `side` in the current diff, or null when the comment is outdated. */
  line: number | null;
  /** RIGHT is the new file, LEFT the old one. */
  side: "LEFT" | "RIGHT";
  author: string;
  /** Markdown as written on GitHub. */
  body: string;
  url: string;
  createdAt: string;
  /** The comment this one replies to, so threads can be grouped. */
  inReplyTo: number | null;
}
/** GitHub as one logged-in user. Methods throw GitHubAuthError on 401 and GitHubRateLimitError when rate limited. */
export interface UserGitHub {
  me(): Promise<GitHubUser>;
  installations(): Promise<Installation[]>;
  installationRepos(installationId: number): Promise<RepoRef[]>;
  /**
   * The repo's canonical owner and name when the user can read it, else null. GitHub redirects
   * renamed and transferred repos, so these can differ from the requested names.
   * @throws GitHubRateLimitError when GitHub rate limits the user.
   */
  canRead(owner: string, repo: string): Promise<RepoRef | null>;
  openPulls(owner: string, repo: string): Promise<PullSummary[]>;
  pull(owner: string, repo: string, n: number): Promise<PullDetail | null>;
  readFile(owner: string, repo: string, path: string, ref: string): Promise<string | null>;
  /** @throws DiffTooLargeError above MAX_DIFF_BYTES. */
  diff(owner: string, repo: string, n: number): Promise<string>;
  /** Inline review comments on the PR, oldest first, at most MAX_REVIEW_COMMENTS. */
  reviewComments(owner: string, repo: string, n: number): Promise<ReviewComment[]>;
}
/** GitHub App gateway: OAuth login, user-scoped access and worker installation access. */
export interface GitHubApi {
  authorizeUrl(state: string): string;
  exchangeCode(code: string): Promise<UserTokens>;
  refresh(refreshToken: string): Promise<UserTokens>;
  forUser(token: string): UserGitHub;
  /** Read-only installation access to one repo, for the worker. */
  forRepo(owner: string, repo: string): Promise<GitHubSource>;
}
/** The user's GitHub token was rejected (401). */
export class GitHubAuthError extends Error {}
/** GitHub rate limited the user (403 with `retry-after` or no remaining quota, or 429). Retryable. */
export class GitHubRateLimitError extends HttpError {
  constructor() {
    super(503, "GitHub rate limit reached. Try again in a minute.");
  }
}
/** A PR diff exceeded {@link MAX_DIFF_BYTES} or GitHub's own diff limit. */
export class DiffTooLargeError extends Error {
  constructor(message = "Diff is larger than 5 MB") {
    super(message);
  }
}
/** Most review comments fetched per PR. */
export const MAX_REVIEW_COMMENTS = 1000;

/** Largest PR diff the server will proxy or analyze. */
export const MAX_DIFF_BYTES = 5 * 1024 * 1024;
