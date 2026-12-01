import { Hono, type Context } from "hono";
import type { AppDeps, AppEnv } from "../app.js";
import { HttpError } from "../errors.js";
import { splitRepoKey } from "../repo-key.js";
import { getClassification } from "../store/classifications.js";
import { addFeedback, foldFeedback } from "../store/feedback.js";
import { parsePositiveInt } from "./params.js";
import { assertRepoAccess } from "./repos.js";
import { FeedbackBodySchema } from "./schema.js";

/** Loads the classification after checking the user can read its repo; 404 otherwise. */
async function loadReadable(deps: AppDeps, c: Context<AppEnv>) {
  const id = parsePositiveInt(c.req.param("id") ?? "", Number.MAX_SAFE_INTEGER);
  const cl = id === null ? null : await getClassification(deps.db, id);
  if (!cl) throw new HttpError(404, "Not found");
  const [owner, repo] = splitRepoKey(cl.repo);
  await assertRepoAccess(deps, c.var.gh, owner, repo);
  if (!cl.result) throw new HttpError(409, "Not classified yet");
  return { cl, fingerprints: cl.result.hunks.map((h) => h.fingerprint) };
}

/** `/api/classifications/:id/feedback`. */
export function feedbackRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get("/:id/feedback", async (c) => {
    const { cl, fingerprints } = await loadReadable(deps, c);
    return c.json(await foldFeedback(deps.db, cl.id, c.var.user.id, fingerprints));
  });

  r.post("/:id/feedback", async (c) => {
    const { cl, fingerprints } = await loadReadable(deps, c);
    const parsed = FeedbackBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || !fingerprints.includes(parsed.data.fingerprint))
      throw new HttpError(400, "Invalid feedback");
    await addFeedback(deps.db, { ...parsed.data, classificationId: cl.id, userId: c.var.user.id });
    return c.json(await foldFeedback(deps.db, cl.id, c.var.user.id, fingerprints));
  });

  return r;
}
