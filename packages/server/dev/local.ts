// Local dev server: the real app against your own repos, using a personal GitHub token instead of a
// GitHub App. Login is skipped and every visitor acts as the token's user, so it only listens on localhost.
// Usage: GH_TOKEN=$(gh auth token) ANTHROPIC_API_KEY=... DATABASE_URL=... pnpm --filter @focal-review/server dev:local
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createGitHub } from "@focal-review/github";
import { serve } from "@hono/node-server";
import { Octokit } from "@octokit/rest";
import { validRepo } from "../src/api/params.js";
import { createApp } from "../src/app.js";
import type { Config } from "../src/config.js";
import { createSealer } from "../src/crypto.js";
import { createDb, migrate } from "../src/db.js";
import { createGitHubApi, withDiffCap } from "../src/github/octokit.js";
import type { GitHubApi, RepoRef } from "../src/github/types.js";
import { startWorker } from "../src/worker.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

if (process.env.NODE_ENV === "production") throw new Error("dev/local.ts skips login; never run it in production");

const port = Number(process.env.FOCAL_PORT ?? 10000);
const base = `http://localhost:${port}`;
const ghToken = required("GH_TOKEN");
const anthropicKey = process.env.ANTHROPIC_API_KEY;
const reposFile = process.env.FOCAL_DEV_REPOS ?? fileURLToPath(new URL("./repos.txt", import.meta.url));

const config: Config = {
  port,
  databaseUrl: required("DATABASE_URL"),
  baseUrl: base,
  // A fixed key keeps sessions across restarts; it only seals the local token.
  secretKey: Buffer.alloc(32, 7),
  // Empty allows any owner: the repos file is the allowlist instead (see canRead below).
  allowedOrgs: [],
  githubAppId: "local",
  githubPrivateKey: "local",
  githubClientId: "local",
  githubClientSecret: "local",
  llmEnv: anthropicKey ? { ANTHROPIC_API_KEY: anthropicKey } : {},
  secrets: anthropicKey ? [ghToken, anthropicKey] : [ghToken],
};

/** The repos in the repos file, re-read on each call so edits apply without a restart. */
async function listedRepos(): Promise<RepoRef[]> {
  const text = await readFile(reposFile, "utf8").catch(() => {
    throw new Error(`Missing ${reposFile}: copy dev/repos.example.txt to dev/repos.txt and list your repos`);
  });
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const [owner = "", name = ""] = line.split("/");
      if (!validRepo(owner, name)) throw new Error(`${reposFile}: "${line}" is not owner/repo`);
      return { owner, name };
    });
}

const isListed = async (owner: string, repo: string) =>
  (await listedRepos()).some((r) => `${r.owner}/${r.name}`.toLowerCase() === `${owner}/${repo}`.toLowerCase());

const real = createGitHubApi(config);
const tokens = { token: ghToken, refreshToken: null, expiresAt: null };
const github: GitHubApi = {
  // Skip OAuth: the callback receives a fixed code and logs in with the token.
  authorizeUrl: (state) => `${base}/auth/callback?code=local&state=${encodeURIComponent(state)}`,
  exchangeCode: () => Promise.resolve(tokens),
  refresh: () => Promise.resolve(tokens),
  forUser(token) {
    const user = real.forUser(token);
    return {
      ...user,
      installations: () => Promise.resolve([{ id: 1, account: "local" }]),
      installationRepos: listedRepos,
      // Only listed repos are reachable, even by URL.
      canRead: async (owner, repo) => ((await isListed(owner, repo)) ? user.canRead(owner, repo) : null),
    };
  },
  forRepo: () => Promise.resolve(withDiffCap(createGitHub(new Octokit({ auth: ghToken, userAgent: "focal-local" })))),
};

await listedRepos();
const db = createDb(config.databaseUrl);
await migrate(db);
const app = createApp({
  config,
  db,
  github,
  sealer: createSealer(config.secretKey),
  webRoot: fileURLToPath(new URL("../../web/dist/", import.meta.url)),
});
startWorker({ db, github, config });
// Only localhost Host headers: a DNS rebinding page would otherwise log in here and read your repos.
const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
const fetch = (req: Request) =>
  hosts.has(req.headers.get("host") ?? "") ? app.fetch(req) : new Response("Forbidden", { status: 403 });
serve({ fetch, port, hostname: "127.0.0.1" }, () =>
  process.stdout.write(`Focal dev server on ${base} (repos from ${reposFile})\n`),
);
