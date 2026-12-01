import type { GitHubSource, PrInfo } from "@focal-review/github";
import {
  DiffTooLargeError,
  GitHubAuthError,
  MAX_DIFF_BYTES,
  type GitHubApi,
  type GitHubUser,
  type Installation,
  type PullDetail,
  type ReviewComment,
  type UserGitHub,
  type UserTokens,
} from "../src/github/types.js";

interface FakeRepo {
  /** Canonical `owner/name` as GitHub spells it. */
  full: string;
  installationId: number;
  readers: Set<string>;
  pulls: PullDetail[];
  /** `${ref}:${path}` -> content */
  files: Record<string, string>;
  diffs: Record<number, string>;
  comments: Record<number, ReviewComment[]>;
}

/** In-memory GitHub for tests and E2E. Codes are user logins; tokens are `tok-<login>-<n>`. */
export class FakeGitHub implements GitHubApi {
  users = new Map<string, GitHubUser>();
  installations: Installation[] = [];
  repos = new Map<string, FakeRepo>();
  revoked = new Set<string>();
  failRefresh = false;
  /** Refresh tokens are single use, as on GitHub. */
  usedRefresh = new Set<string>();
  refreshCalls = 0;
  /** Error thrown by the next refresh, e.g. a 502. */
  refreshError: Error | null = null;
  calls: string[] = [];
  /** Old lowercased `owner/name` -> current one, followed like GitHub's 301 for renamed or transferred repos. */
  redirects = new Map<string, string>();
  /** Error thrown by every user call, e.g. a GitHubRateLimitError. */
  userError: Error | null = null;
  private n = 0;

  addUser(login: string): GitHubUser {
    const u = { id: this.users.size + 1, login, avatarUrl: `https://avatars.githubusercontent.com/u/${login}` };
    this.users.set(login, u);
    return u;
  }

  addRepo(full: string, opts: { installationId: number; readers: string[] }): FakeRepo {
    const repo = {
      full,
      installationId: opts.installationId,
      readers: new Set(opts.readers),
      pulls: [],
      files: {},
      diffs: {},
      comments: {},
    };
    this.repos.set(full.toLowerCase(), repo);
    return repo;
  }

  addPull(full: string, p: Partial<PullDetail> & { number: number }, diff = ""): PullDetail {
    const pull: PullDetail = {
      title: `PR ${p.number}`,
      author: "alice",
      draft: false,
      updatedAt: "2026-10-16T00:00:00Z",
      headSha: `head${p.number}`,
      baseSha: `base${p.number}`,
      url: `https://github.com/${full}/pull/${p.number}`,
      state: "open",
      merged: false,
      ...p,
    };
    const repo = this.repos.get(full.toLowerCase())!;
    repo.pulls = [...repo.pulls.filter((x) => x.number !== p.number), pull];
    repo.diffs[p.number] = diff;
    return pull;
  }

  authorizeUrl(state: string): string {
    return `/auth/callback?code=${encodeURIComponent(this.nextLogin)}&state=${encodeURIComponent(state)}`;
  }
  /** Login the next authorize redirect signs in as (E2E). */
  nextLogin = "alice";

  async exchangeCode(code: string): Promise<UserTokens> {
    if (!this.users.has(code)) throw Object.assign(new Error("bad_verification_code"), { status: 400 });
    return this.issue(code);
  }

  async refresh(refreshToken: string): Promise<UserTokens> {
    this.refreshCalls++;
    if (this.refreshError) throw this.refreshError;
    if (this.failRefresh || this.usedRefresh.has(refreshToken) || !refreshToken.startsWith("ref-"))
      throw Object.assign(new Error("bad_refresh"), { status: 400 });
    this.usedRefresh.add(refreshToken);
    return this.issue(refreshToken.slice(4).replace(/-\d+$/, ""));
  }

  private issue(login: string): UserTokens {
    this.n++;
    return {
      token: `tok-${login}-${this.n}`,
      refreshToken: `ref-${login}-${this.n}`,
      expiresAt: new Date(Date.now() + 8 * 3600_000),
    };
  }

  private loginOf(token: string): string {
    if (this.revoked.has(token)) throw new GitHubAuthError("revoked");
    const m = /^tok-(.+)-\d+$/.exec(token);
    if (!m || !this.users.has(m[1]!)) throw new GitHubAuthError("unknown token");
    return m[1]!;
  }

  /** Moves a repo to a new name or owner, leaving a redirect from the old one. */
  rename(from: string, to: string): void {
    const repo = this.repos.get(from.toLowerCase())!;
    this.repos.delete(from.toLowerCase());
    this.repos.set(to.toLowerCase(), { ...repo, full: to });
    this.redirects.set(from.toLowerCase(), to.toLowerCase());
  }

  private readable(login: string, owner: string, repo: string): FakeRepo | null {
    // GitHub names are case-insensitive.
    const key = `${owner}/${repo}`.toLowerCase();
    const r = this.repos.get(this.redirects.get(key) ?? key);
    return r && r.readers.has(login) ? r : null;
  }

  forUser(token: string): UserGitHub {
    const who = () => this.loginOf(token);
    const call = (name: string) => {
      this.calls.push(`${name}:${token}`);
      if (this.userError) throw this.userError;
    };
    return {
      me: async () => (call("me"), this.users.get(who())!),
      installations: async () => {
        call("installations");
        const login = who();
        const ids = new Set([...this.repos.values()].filter((r) => r.readers.has(login)).map((r) => r.installationId));
        return this.installations.filter((i) => ids.has(i.id));
      },
      installationRepos: async (id) => {
        call("installationRepos");
        const login = who();
        return [...this.repos.entries()]
          .filter(([, r]) => r.installationId === id && r.readers.has(login))
          .map(([full]) => ({ owner: full.split("/")[0]!, name: full.split("/")[1]! }));
      },
      canRead: async (owner, repo) => {
        call(`canRead:${owner}/${repo}`);
        const r = this.readable(who(), owner, repo);
        return r && { owner: r.full.split("/")[0]!, name: r.full.split("/")[1]! };
      },
      openPulls: async (owner, repo) => (
        call(`openPulls:${owner}/${repo}`),
        (this.readable(who(), owner, repo)?.pulls ?? []).filter((p) => p.state === "open")
      ),
      pull: async (owner, repo, n) => (
        call(`pull:${owner}/${repo}`),
        this.readable(who(), owner, repo)?.pulls.find((p) => p.number === n) ?? null
      ),
      readFile: async (owner, repo, path, ref) => (
        call(`readFile:${owner}/${repo}`),
        this.readable(who(), owner, repo)?.files[`${ref}:${path}`] ?? null
      ),
      diff: async (owner, repo, n) => {
        call(`diff:${owner}/${repo}`);
        const d = this.readable(who(), owner, repo)?.diffs[n];
        if (d === undefined) throw Object.assign(new Error("Not Found"), { status: 404 });
        if (Buffer.byteLength(d) > MAX_DIFF_BYTES) throw new DiffTooLargeError();
        return d;
      },
      reviewComments: async (owner, repo, n) => {
        call(`reviewComments:${owner}/${repo}`);
        const r = this.readable(who(), owner, repo);
        if (!r?.pulls.some((p) => p.number === n)) throw Object.assign(new Error("Not Found"), { status: 404 });
        return r.comments[n] ?? [];
      },
    };
  }

  async forRepo(owner: string, repo: string): Promise<GitHubSource> {
    const r = this.repos.get(`${owner}/${repo}`.toLowerCase());
    if (!r) throw Object.assign(new Error("Not Found"), { status: 404 });
    this.calls.push(`forRepo:${owner}/${repo}`);
    const pull = (n: number) => {
      const p = r.pulls.find((x) => x.number === n);
      if (!p) throw Object.assign(new Error("Not Found"), { status: 404 });
      return p;
    };
    return {
      getPr: async (_o, _r, n): Promise<PrInfo> => {
        const p = pull(n);
        return { title: p.title, url: p.url, headSha: p.headSha, baseSha: p.baseSha, changedFiles: 1 };
      },
      getDiff: async (_o, _r, n) => (pull(n), r.diffs[n] ?? ""),
      readFile: async (_o, _r, path, ref) => r.files[`${ref}:${path}`] ?? null,
      listFiles: async (_o, _r, ref) =>
        Object.keys(r.files)
          .filter((k) => k.startsWith(`${ref}:`))
          .map((k) => k.slice(ref.length + 1)),
    };
  }
}
