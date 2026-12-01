import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGitHubApi, MAX_OPEN_PULLS } from "../src/github/octokit.js";
import {
  DiffTooLargeError,
  GitHubAuthError,
  GitHubRateLimitError,
  MAX_DIFF_BYTES,
  MAX_REVIEW_COMMENTS,
} from "../src/github/types.js";

const cfg = {
  githubAppId: "1",
  githubPrivateKey: "unused",
  githubClientId: "Iv1.x",
  githubClientSecret: "s",
  baseUrl: "https://focal.example.com",
};

/** Routes fetch by URL path; returns JSON with optional Link header. */
function fakeFetch(
  routes: Record<
    string,
    (url: URL) => { status?: number; body: unknown; link?: string; raw?: string; headers?: Record<string, string> }
  >,
) {
  return (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const key = Object.keys(routes).find((k) => url.pathname === k);
    if (!key)
      return new Response(JSON.stringify({ message: "Not Found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    const r = routes[key]!(url);
    const headers: Record<string, string> = { "content-type": r.raw === undefined ? "application/json" : "text/plain" };
    if (r.link) headers.link = r.link;
    Object.assign(headers, r.headers);
    const res = new Response(r.raw ?? JSON.stringify(r.body), { status: r.status ?? 200, headers });
    // Octokit's paginate normalizer parses response.url, which is empty on a constructed Response.
    Object.defineProperty(res, "url", { value: url.href });
    return res;
  }) as typeof fetch;
}

const pull = (n: number) => ({
  number: n,
  title: `t${n}`,
  user: { login: "a" },
  draft: false,
  updated_at: "2026-10-16T00:00:00Z",
  head: { sha: `h${n}` },
  base: { sha: `b${n}` },
  html_url: `https://github.com/o/r/pull/${n}`,
  state: "open",
  merged_at: null,
});

describe("createGitHubApi user access", () => {
  it("paginates open pulls and installation repos", async () => {
    const api = createGitHubApi(cfg, {
      fetch: fakeFetch({
        "/repos/o/r/pulls": (u) =>
          u.searchParams.get("page") === "2"
            ? { body: [pull(101)] }
            : {
                body: Array.from({ length: 100 }, (_, i) => pull(i + 1)),
                link: '<https://api.github.com/repos/o/r/pulls?page=2>; rel="next"',
              },
        "/user/installations/9/repositories": (u) =>
          u.searchParams.get("page") === "2"
            ? { body: { total_count: 2, repositories: [{ name: "b", owner: { login: "o" } }] } }
            : {
                body: { total_count: 2, repositories: [{ name: "a", owner: { login: "o" } }] },
                link: '<https://api.github.com/user/installations/9/repositories?page=2>; rel="next"',
              },
      }),
    });
    const gh = api.forUser("t");
    expect(await gh.openPulls("o", "r")).toHaveLength(101);
    expect(await gh.installationRepos(9)).toEqual([
      { owner: "o", name: "a" },
      { owner: "o", name: "b" },
    ]);
  });

  it(`stops listing open pulls at ${MAX_OPEN_PULLS}`, async () => {
    let requests = 0;
    const api = createGitHubApi(cfg, {
      fetch: fakeFetch({
        "/repos/o/r/pulls": (u) => {
          const page = Number(u.searchParams.get("page") ?? "1");
          requests++;
          return {
            body: Array.from({ length: 100 }, (_, i) => pull((page - 1) * 100 + i + 1)),
            link: `<https://api.github.com/repos/o/r/pulls?page=${page + 1}>; rel="next"`,
          };
        },
      }),
    });
    expect(await api.forUser("t").openPulls("o", "r")).toHaveLength(MAX_OPEN_PULLS);
    expect(requests).toBe(MAX_OPEN_PULLS / 100);
  });

  it(`maps review comments and stops at ${MAX_REVIEW_COMMENTS}`, async () => {
    const raw = (id: number) => ({
      id,
      path: "src/a.ts",
      line: id === 1 ? null : 7,
      side: id === 2 ? "LEFT" : "RIGHT",
      user: id === 3 ? null : { login: "bob" },
      body: "Hm",
      html_url: `https://github.com/o/r/pull/1#discussion_r${id}`,
      created_at: "2026-10-16T00:00:00Z",
      in_reply_to_id: id === 3 ? 2 : undefined,
    });
    let requests = 0;
    const api = createGitHubApi(cfg, {
      fetch: fakeFetch({
        "/repos/o/r/pulls/1/comments": (u) => {
          const page = Number(u.searchParams.get("page") ?? "1");
          requests++;
          return {
            body: Array.from({ length: 100 }, (_, i) => raw((page - 1) * 100 + i + 1)),
            link: `<https://api.github.com/repos/o/r/pulls/1/comments?page=${page + 1}>; rel="next"`,
          };
        },
      }),
    });
    const comments = await api.forUser("t").reviewComments("o", "r", 1);
    expect(comments).toHaveLength(MAX_REVIEW_COMMENTS);
    expect(requests).toBe(MAX_REVIEW_COMMENTS / 100);
    expect(comments.slice(0, 3)).toEqual([
      expect.objectContaining({ id: 1, line: null, side: "RIGHT", author: "bob", inReplyTo: null }),
      expect.objectContaining({ id: 2, line: 7, side: "LEFT" }),
      expect.objectContaining({ id: 3, author: "ghost", inReplyTo: 2 }),
    ]);
  });

  it("maps 401 to GitHubAuthError and 404 to null", async () => {
    const api = createGitHubApi(cfg, {
      fetch: fakeFetch({ "/user": () => ({ status: 401, body: { message: "Bad credentials" } }) }),
    });
    const gh = api.forUser("t");
    await expect(gh.me()).rejects.toBeInstanceOf(GitHubAuthError);
    expect(await gh.canRead("o", "missing")).toBeNull();
    expect(await gh.pull("o", "missing", 1)).toBeNull();
  });

  it("returns the canonical owner and name GitHub answers with after a redirect", async () => {
    const api = createGitHubApi(cfg, {
      fetch: fakeFetch({ "/repos/o/old": () => ({ body: { name: "new", owner: { login: "Elsewhere" } } }) }),
    });
    expect(await api.forUser("t").canRead("o", "old")).toEqual({ owner: "Elsewhere", name: "new" });
  });

  it("treats a plain 403 as no access", async () => {
    const api = createGitHubApi(cfg, {
      fetch: fakeFetch({
        "/repos/o/r": () => ({
          status: 403,
          body: { message: "Resource not accessible" },
          headers: { "x-ratelimit-remaining": "4999" },
        }),
      }),
    });
    expect(await api.forUser("t").canRead("o", "r")).toBeNull();
  });

  it.each([
    ["no remaining quota", { "x-ratelimit-remaining": "0" }],
    ["a retry-after header", { "retry-after": "30" }],
  ])("throws GitHubRateLimitError for a 403 with %s", async (_, headers) => {
    const api = createGitHubApi(cfg, {
      fetch: fakeFetch({
        "/repos/o/r": () => ({ status: 403, body: { message: "rate limit exceeded" }, headers }),
        "/repos/o/r/pulls/1": () => ({ status: 403, body: { message: "rate limit exceeded" }, headers }),
      }),
    });
    const gh = api.forUser("t");
    await expect(gh.canRead("o", "r")).rejects.toBeInstanceOf(GitHubRateLimitError);
    await expect(gh.pull("o", "r", 1)).rejects.toBeInstanceOf(GitHubRateLimitError);
  });

  it("rejects diffs over the cap", async () => {
    const api = createGitHubApi(cfg, {
      fetch: fakeFetch({ "/repos/o/r/pulls/1": () => ({ body: null, raw: "x".repeat(MAX_DIFF_BYTES + 1) }) }),
    });
    await expect(api.forUser("t").diff("o", "r", 1)).rejects.toBeInstanceOf(DiffTooLargeError);
  });

  it.each([406, 422])("maps a %i diff response to DiffTooLargeError", async (status) => {
    const api = createGitHubApi(cfg, {
      fetch: fakeFetch({ "/repos/o/r/pulls/1": () => ({ status, body: { message: "diff too large" } }) }),
    });
    await expect(api.forUser("t").diff("o", "r", 1)).rejects.toThrow(
      new DiffTooLargeError("GitHub cannot produce a diff this large"),
    );
  });

  it("builds the authorize URL with state and callback", () => {
    const url = new URL(createGitHubApi(cfg).authorizeUrl("st"));
    expect(url.origin).toBe("https://github.com");
    expect(url.searchParams.get("state")).toBe("st");
    expect(url.searchParams.get("redirect_uri")).toBe("https://focal.example.com/auth/callback");
  });
});

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    // oauth-methods computes token expiry from the response Date header.
    headers: { "content-type": "application/json", date: new Date().toUTCString() },
  });

/** Records requests and answers from `routes`, keyed by `METHOD url-without-query`. */
function recordingFetch(routes: Record<string, () => Response>) {
  const calls: Array<{ key: string; body: unknown }> = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : undefined;
    const url = new URL(req ? req.url : (input as string | URL));
    const key = `${init?.method ?? req?.method ?? "GET"} ${url.origin}${url.pathname}`;
    const raw = init?.body ?? (req ? await req.text() : undefined);
    calls.push({ key, body: typeof raw === "string" && raw ? (JSON.parse(raw) as unknown) : undefined });
    const route = routes[key];
    if (!route) throw new Error(`unexpected fetch ${key}`);
    const res = route();
    Object.defineProperty(res, "url", { value: url.href });
    return res;
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

describe("createGitHubApi app and OAuth gateway", () => {
  it("scopes the installation token to the repo with read-only permissions", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const { fetch, calls } = recordingFetch({
      "GET https://api.github.com/repos/o/r/installation": () => jsonRes({ id: 5 }),
      "POST https://api.github.com/app/installations/5/access_tokens": () =>
        jsonRes(
          {
            token: "ghs_inst",
            expires_at: "2099-01-01T00:00:00Z",
            permissions: { contents: "read", pull_requests: "read", metadata: "read" },
            repository_selection: "selected",
          },
          201,
        ),
    });
    await createGitHubApi({ ...cfg, githubPrivateKey: privateKey }, { fetch }).forRepo("o", "r");
    expect(calls.find((c) => c.key.startsWith("POST") && c.key.endsWith("/access_tokens"))!.body).toEqual({
      repositories: ["r"],
      permissions: { contents: "read", pull_requests: "read", metadata: "read" },
    });
  });

  it("maps an oversized installation diff to DiffTooLargeError", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const { fetch } = recordingFetch({
      "GET https://api.github.com/repos/o/r/installation": () => jsonRes({ id: 5 }),
      "POST https://api.github.com/app/installations/5/access_tokens": () =>
        jsonRes({ token: "ghs_inst", expires_at: "2099-01-01T00:00:00Z" }, 201),
      "GET https://api.github.com/repos/o/r/pulls/1": () => jsonRes({ message: "diff too large" }, 406),
    });
    const source = await createGitHubApi({ ...cfg, githubPrivateKey: privateKey }, { fetch }).forRepo("o", "r");
    await expect(source.getDiff("o", "r", 1)).rejects.toBeInstanceOf(DiffTooLargeError);
  });

  const tokenResponse = {
    access_token: "ghu_new",
    refresh_token: "ghr_new",
    expires_in: 28800,
    refresh_token_expires_in: 15811200,
    token_type: "bearer",
    scope: "",
  };
  const OAUTH = "POST https://github.com/login/oauth/access_token";

  it("exchanges a code and refreshes a token", async () => {
    const { fetch } = recordingFetch({ [OAUTH]: () => jsonRes(tokenResponse) });
    const api = createGitHubApi(cfg, { fetch });
    for (const tokens of [await api.exchangeCode("code"), await api.refresh("ghr_old")]) {
      expect(tokens).toMatchObject({ token: "ghu_new", refreshToken: "ghr_new" });
      expect(tokens.expiresAt!.getTime()).toBeGreaterThan(Date.now());
    }
  });

  it("surfaces bad_refresh_token as an error with status 400", async () => {
    const { fetch } = recordingFetch({
      [OAUTH]: () =>
        jsonRes({ error: "bad_refresh_token", error_description: "The refresh token passed is incorrect" }),
    });
    await expect(createGitHubApi(cfg, { fetch }).refresh("ghr_old")).rejects.toMatchObject({ status: 400 });
  });
});
