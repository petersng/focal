import { createGitHub, isDiffLimitStatus, statusOf, type GitHubSource } from "@focal-review/github";
import { createAppAuth } from "@octokit/auth-app";
import { exchangeWebFlowCode, getWebFlowAuthorizationUrl, refreshToken } from "@octokit/oauth-methods";
import { request as baseRequest } from "@octokit/request";
import { Octokit, type RestEndpointMethodTypes } from "@octokit/rest";
import type { Config } from "../config.js";
import {
  DiffTooLargeError,
  GitHubAuthError,
  GitHubRateLimitError,
  MAX_DIFF_BYTES,
  MAX_REVIEW_COMMENTS,
  type GitHubApi,
  type PullDetail,
  type ReviewComment,
  type UserGitHub,
  type UserTokens,
} from "./types.js";

const DIFF_LIMIT_MESSAGE = "GitHub cannot produce a diff this large";

/** Fetches a PR diff, mapping GitHub's own size limit and {@link MAX_DIFF_BYTES} to DiffTooLargeError. */
async function cappedDiff(files: GitHubSource, owner: string, repo: string, n: number): Promise<string> {
  const text = await files.getDiff(owner, repo, n).catch((err: unknown) => {
    if (isDiffLimitStatus(statusOf(err))) throw new DiffTooLargeError(DIFF_LIMIT_MESSAGE);
    throw err;
  });
  if (Buffer.byteLength(text) > MAX_DIFF_BYTES) throw new DiffTooLargeError();
  return text;
}

/** Wraps a GitHubSource so `getDiff` throws DiffTooLargeError for diffs GitHub refuses or over MAX_DIFF_BYTES. */
export const withDiffCap = (files: GitHubSource): GitHubSource => ({
  ...files,
  getDiff: (owner, repo, n) => cappedDiff(files, owner, repo, n),
});

const noop = () => {};
const log = { debug: noop, info: noop, warn: noop, error: noop };
const userAgent = "focal-server";

type AppConfig = Pick<Config, "githubAppId" | "githubPrivateKey" | "githubClientId" | "githubClientSecret" | "baseUrl">;

type RawPull =
  | RestEndpointMethodTypes["pulls"]["list"]["response"]["data"][number]
  | RestEndpointMethodTypes["pulls"]["get"]["response"]["data"];

/** Most open PRs listed per repo; the newest updated come first. */
export const MAX_OPEN_PULLS = 300;

const toPull = (p: RawPull): PullDetail => ({
  number: p.number,
  title: p.title,
  author: p.user?.login ?? "ghost",
  draft: p.draft ?? false,
  updatedAt: p.updated_at,
  headSha: p.head.sha,
  baseSha: p.base.sha,
  url: p.html_url,
  state: p.state === "open" ? "open" : "closed",
  merged: p.merged_at !== null,
});

const toComment = (
  c: RestEndpointMethodTypes["pulls"]["listReviewComments"]["response"]["data"][number],
): ReviewComment => ({
  id: c.id,
  path: c.path,
  line: c.line ?? null,
  side: c.side === "LEFT" ? "LEFT" : "RIGHT",
  author: c.user?.login ?? "ghost",
  body: c.body,
  url: c.html_url,
  createdAt: c.created_at,
  inReplyTo: c.in_reply_to_id ?? null,
});

const toTokens = (a: { token: string; refreshToken?: string; expiresAt?: string }): UserTokens => ({
  token: a.token,
  refreshToken: a.refreshToken ?? null,
  expiresAt: a.expiresAt ? new Date(a.expiresAt) : null,
});

/** A 429, or a 403 that GitHub marks as a rate limit rather than a permission failure. */
function isRateLimit(err: unknown): boolean {
  const status = statusOf(err);
  if (status === 429) return true;
  const headers = (err as { response?: { headers?: Record<string, string | number | undefined> } })?.response?.headers;
  return (
    status === 403 &&
    headers !== undefined &&
    (headers["retry-after"] !== undefined || `${headers["x-ratelimit-remaining"]}` === "0")
  );
}

/**
 * Runs a GitHub call, turning 401 into GitHubAuthError so the session layer can refresh,
 * and rate limits into GitHubRateLimitError.
 */
async function userCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (statusOf(err) === 401) throw new GitHubAuthError("GitHub rejected the user token");
    if (isRateLimit(err)) throw new GitHubRateLimitError();
    throw err;
  }
}

/** `fn()` or `missing` on 404 or a non rate limit 403. */
async function orMissing<T, M>(fn: () => Promise<T>, missing: M): Promise<T | M> {
  try {
    return await userCall(fn);
  } catch (err) {
    const s = statusOf(err);
    if (s === 404 || s === 403) return missing;
    throw err;
  }
}

/**
 * The real GitHub App gateway: user OAuth (web flow with expiring tokens), user-scoped reads,
 * and repo-scoped read-only installation tokens for the worker.
 * @param opts.fetch Test hook replacing the HTTP layer.
 */
export function createGitHubApi(cfg: AppConfig, opts: { fetch?: typeof fetch } = {}): GitHubApi {
  const requestOpts = opts.fetch ? { fetch: opts.fetch } : {};
  const request = baseRequest.defaults({ request: requestOpts, headers: { "user-agent": userAgent } });
  const redirectUrl = `${cfg.baseUrl}/auth/callback`;
  const oauth = {
    clientType: "github-app" as const,
    clientId: cfg.githubClientId,
    clientSecret: cfg.githubClientSecret,
    request,
  };
  // Created lazily: createAppAuth validates the private key eagerly.
  let appClient: Octokit | undefined;
  const getApp = () =>
    (appClient ??= new Octokit({
      authStrategy: createAppAuth,
      auth: { appId: cfg.githubAppId, privateKey: cfg.githubPrivateKey },
      request: requestOpts,
      log,
      userAgent,
    }));

  return {
    authorizeUrl: (state) =>
      getWebFlowAuthorizationUrl({ clientType: "github-app", clientId: cfg.githubClientId, redirectUrl, state }).url,

    async exchangeCode(code) {
      const { authentication } = await exchangeWebFlowCode({ ...oauth, code, redirectUrl });
      return toTokens(authentication);
    },

    async refresh(token) {
      const { authentication } = await refreshToken({ ...oauth, refreshToken: token });
      return toTokens(authentication);
    },

    forUser(token): UserGitHub {
      const o = new Octokit({ auth: token, request: requestOpts, log, userAgent });
      const files = createGitHub(o);
      return {
        me: () =>
          userCall(async () => {
            const { data } = await o.rest.users.getAuthenticated();
            return { id: data.id, login: data.login, avatarUrl: data.avatar_url };
          }),
        installations: () =>
          userCall(async () =>
            (await o.paginate(o.rest.apps.listInstallationsForAuthenticatedUser, { per_page: 100 })).map((i) => ({
              id: i.id,
              account: i.account && "login" in i.account ? i.account.login : "",
            })),
          ),
        installationRepos: (installationId) =>
          userCall(async () =>
            (
              await o.paginate(o.rest.apps.listInstallationReposForAuthenticatedUser, {
                installation_id: installationId,
                per_page: 100,
              })
            ).map((r) => ({ owner: r.owner.login, name: r.name })),
          ),
        canRead: (owner, repo) =>
          orMissing(async () => {
            const { data } = await o.rest.repos.get({ owner, repo });
            return { owner: data.owner.login, name: data.name };
          }, null),
        openPulls: (owner, repo) =>
          userCall(async () => {
            let seen = 0;
            const pulls = await o.paginate(
              o.rest.pulls.list,
              { owner, repo, state: "open", sort: "updated", direction: "desc", per_page: 100 },
              (res, done) => {
                seen += res.data.length;
                if (seen >= MAX_OPEN_PULLS) done();
                return res.data;
              },
            );
            return pulls.slice(0, MAX_OPEN_PULLS).map(toPull);
          }),
        pull: (owner, repo, n) =>
          orMissing(async () => toPull((await o.rest.pulls.get({ owner, repo, pull_number: n })).data), null),
        readFile: (owner, repo, path, ref) => userCall(() => files.readFile(owner, repo, path, ref)),
        diff: (owner, repo, n) => userCall(() => cappedDiff(files, owner, repo, n)),
        reviewComments: (owner, repo, n) =>
          userCall(async () => {
            let seen = 0;
            const comments = await o.paginate(
              o.rest.pulls.listReviewComments,
              { owner, repo, pull_number: n, per_page: 100 },
              (res, done) => {
                seen += res.data.length;
                if (seen >= MAX_REVIEW_COMMENTS) done();
                return res.data;
              },
            );
            return comments.slice(0, MAX_REVIEW_COMMENTS).map(toComment);
          }),
      };
    },

    async forRepo(owner, repo) {
      const app = getApp();
      const { data } = await app.rest.apps.getRepoInstallation({ owner, repo });
      // Reuses the App Octokit's auth, so installation tokens share one cache.
      const { token } = (await app.auth({
        type: "installation",
        installationId: data.id,
        repositoryNames: [repo],
        permissions: { contents: "read", pull_requests: "read", metadata: "read" },
      })) as { token: string };
      return withDiffCap(createGitHub(new Octokit({ auth: token, request: requestOpts, log, userAgent })));
    },
  };
}
