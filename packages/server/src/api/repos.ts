import { CORE_VERSION } from "@focal-review/core";
import { parseRepoPolicy, POLICY_PATH, statusOf } from "@focal-review/github";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { AppDeps, AppEnv } from "../app.js";
import { HttpError } from "../errors.js";
import { DiffTooLargeError, type UserGitHub } from "../github/types.js";
import { repoKey } from "../repo-key.js";
import { currentFor, enqueueWithinLimit, latestByPr, requeueForRerun, type JobKey } from "../store/classifications.js";
import { countTiers, parsePositiveInt, toView, validRepo } from "./params.js";
import {
  ClassifyBodySchema,
  MAX_ACTIVE_JOBS_PER_USER,
  type PullDetailView,
  type PullRow,
  type RepoView,
} from "./schema.js";

const notFound = () => new HttpError(404, "Not found");
const limitError = () =>
  new HttpError(429, `You have ${MAX_ACTIVE_JOBS_PER_USER} classifications running. Wait for one to finish.`);

/**
 * Throws a plain 404 unless the repo is well formed, on an allowed org and readable by the user.
 * A renamed or transferred repo is refused too: GitHub's redirect could otherwise reach a repo on another org.
 */
export async function assertRepoAccess(deps: AppDeps, gh: UserGitHub, owner: string, repo: string): Promise<void> {
  const allowed = deps.config.allowedOrgs;
  if (!validRepo(owner, repo)) throw notFound();
  if (allowed.length && !allowed.includes(owner.toLowerCase())) throw notFound();
  const canonical = await gh.canRead(owner, repo);
  if (!canonical || repoKey(canonical.owner, canonical.name) !== repoKey(owner, repo)) throw notFound();
}

/** Validates `:owner/:repo`, the org allowlist and the user's GitHub read access. Any failure is a plain 404. */
function repoAccess(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await assertRepoAccess(deps, c.var.gh, c.req.param("owner") ?? "", c.req.param("repo") ?? "");
    await next();
  };
}

/** Rejects a malformed `:n` before any GitHub call. */
const validPrNumber: MiddlewareHandler<AppEnv> = async (c, next) => {
  prNumber(c);
  await next();
};

function prNumber(c: Context<AppEnv>): number {
  const n = parsePositiveInt(c.req.param("n") ?? "");
  if (n === null) throw notFound();
  return n;
}

/** The PR (404 if gone), its base-branch policy and the job key for the current head. */
async function currentKey(c: Context<AppEnv>, n: number) {
  const owner = c.req.param("owner")!;
  const repo = c.req.param("repo")!;
  const pull = await c.var.gh.pull(owner, repo, n);
  if (!pull) throw notFound();
  const policy = parseRepoPolicy(await c.var.gh.readFile(owner, repo, POLICY_PATH, pull.baseSha));
  const key: JobKey = {
    repo: repoKey(owner, repo),
    pr: n,
    headSha: pull.headSha,
    policyHash: policy.hash,
    coreVersion: CORE_VERSION,
  };
  return { pull, policy, key };
}

/**
 * Routes under `/api/repos`: repo list, open PRs, PR detail, diff proxy, review comments and classify.
 * Mount behind `requireUser`.
 * @param deps App dependencies.
 */
export function repoRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  const allowed = deps.config.allowedOrgs;

  r.get("/", async (c) => {
    const installs = (await c.var.gh.installations()).filter(
      (i) => !allowed.length || allowed.includes(i.account.toLowerCase()),
    );
    const repos = (await Promise.all(installs.map((i) => c.var.gh.installationRepos(i.id)))).flat();
    const views: RepoView[] = [...new Set(repos.map((x) => `${x.owner}/${x.name}`))]
      .sort()
      .map((fullName) => ({ fullName }));
    return c.json(views);
  });

  r.use("/:owner/:repo/pulls/:n/*", validPrNumber);
  r.use("/:owner/:repo/*", repoAccess(deps));

  r.get("/:owner/:repo/pulls", async (c) => {
    const owner = c.req.param("owner");
    const repo = c.req.param("repo");
    const pulls = await c.var.gh.openPulls(owner, repo);
    const latest = await latestByPr(
      deps.db,
      repoKey(owner, repo),
      pulls.map((p) => p.number),
    );
    const rows: PullRow[] = pulls.map((p) => {
      const cl = latest.get(p.number);
      return {
        number: p.number,
        title: p.title,
        author: p.author,
        draft: p.draft,
        updatedAt: p.updatedAt,
        headSha: p.headSha,
        url: p.url,
        // Inbox staleness compares heads only; the PR view also compares policy and core version.
        classification: cl
          ? {
              id: cl.id,
              status: cl.status,
              stale: cl.headSha !== p.headSha,
              counts: cl.result ? countTiers(cl.result) : null,
            }
          : null,
      };
    });
    return c.json(rows);
  });

  r.get("/:owner/:repo/pulls/:n", async (c) => {
    const { pull, policy, key } = await currentKey(c, prNumber(c));
    const { classification, stale } = await currentFor(deps.db, key);
    const view: PullDetailView = {
      pull,
      policy: { ok: policy.ok, hash: policy.hash, error: policy.ok ? null : policy.error },
      classification: classification ? toView(classification, stale) : null,
    };
    return c.json(view);
  });

  r.get("/:owner/:repo/pulls/:n/diff", async (c) => {
    const n = prNumber(c);
    try {
      const text = await c.var.gh.diff(c.req.param("owner"), c.req.param("repo"), n);
      return c.text(text, 200, { "content-type": "text/plain; charset=utf-8" });
    } catch (err) {
      if (err instanceof DiffTooLargeError) throw new HttpError(413, err.message);
      if (statusOf(err) === 404) throw notFound();
      throw err;
    }
  });

  r.get("/:owner/:repo/pulls/:n/comments", async (c) => {
    const n = prNumber(c);
    try {
      return c.json(await c.var.gh.reviewComments(c.req.param("owner"), c.req.param("repo"), n));
    } catch (err) {
      if (statusOf(err) === 404) throw notFound();
      throw err;
    }
  });

  r.post("/:owner/:repo/pulls/:n/classify", async (c) => {
    const parsed = ClassifyBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HttpError(400, "Invalid request");
    const { key } = await currentKey(c, prNumber(c));
    const userId = c.var.user.id;

    if (parsed.data.rerun) {
      const outcome = await requeueForRerun(deps.db, key, userId, MAX_ACTIVE_JOBS_PER_USER);
      if (outcome === "limit") throw limitError();
      if (outcome === "too_soon") throw new HttpError(429, "Re-run is limited to once a minute");
      if (outcome === "requeued") {
        const { classification } = await currentFor(deps.db, key);
        return c.json(toView(classification!, false), 202);
      }
    }
    // An existing job for this key (including an active one being re-run) is returned even at the limit.
    const queued = await enqueueWithinLimit(deps.db, key, userId, MAX_ACTIVE_JOBS_PER_USER);
    if (queued === "limit") throw limitError();
    return c.json(toView(queued.job, false), queued.created ? 202 : 200);
  });

  return r;
}
