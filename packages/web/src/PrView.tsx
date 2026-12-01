import type { HunkResult } from "@focal-review/core";
import type {
  ClassificationView,
  FeedbackBody,
  FeedbackView,
  PullDetailView,
  ReviewComment,
} from "@focal-review/server/api";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router";
import { ApiError, getJson, getText, postJson } from "./api.js";
import { mapHunkDiff, parseDiffText } from "./diff.js";
import { HunkCard } from "./HunkCard.js";
import { type InlineKind, InlineToggles, loadShown, saveShown } from "./inline.js";
import { githubFilesUrl, githubFileUrl } from "./links.js";
import { MAX_POLL_FAILURES } from "./polling.js";
import { byRisk, type Risk } from "./risk.js";
import { useCardKeys } from "./useCardKeys.js";

const DEGRADED: Record<string, string> = { llm: "LLM unavailable: rules only", llm_partial: "LLM skipped some hunks" };
const active = (c: ClassificationView | null) => c !== null && (c.status === "queued" || c.status === "running");
const NO_HUNKS: HunkResult[] = [];
const NO_COMMENTS: ReviewComment[] = [];
const message = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);

/**
 * Pull request page: queues a classification on first open, polls until it finishes, then shows
 * tier 1 hunks first with diffs, feedback and reviewed progress.
 * @param pollMs Poll interval while a job is queued or running.
 */
export function PrView({ pollMs = 2000 }: { pollMs?: number }) {
  const { owner = "", repo = "", n = "" } = useParams();
  // React Router decodes %2F in params, so re-encode each segment.
  const base = `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${encodeURIComponent(n)}`;
  const [view, setView] = useState<PullDetailView | null>(null);
  const [diff, setDiff] = useState<ReturnType<typeof parseDiffText> | null>(null);
  const [reviewComments, setReviewComments] = useState<ReviewComment[]>([]);
  const [commentsFailed, setCommentsFailed] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackView>({});
  const [banner, setBanner] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackAttempt, setFeedbackAttempt] = useState(0);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [pollStopped, setPollStopped] = useState(false);
  const [queued, setQueued] = useState(false);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [shown, setShown] = useState(loadShown);
  const autoQueued = useRef(false);
  const failures = useRef(0);
  const refreshSeq = useRef(0);
  const feedbackRef = useRef<FeedbackView>({});
  const activeResult = useRef<number | null>(null);
  const saves = useRef<Promise<unknown>>(Promise.resolve());

  const applyFeedback = useCallback((f: FeedbackView) => {
    feedbackRef.current = f;
    setFeedback(f);
  }, []);

  /** Fetches the pull request; only the latest call updates state, and repeated failures stop the poll. */
  const refresh = useCallback(async (): Promise<PullDetailView | null> => {
    const seq = ++refreshSeq.current;
    try {
      const v = await getJson<PullDetailView>(base);
      if (seq !== refreshSeq.current) return v;
      failures.current = 0;
      setRefreshError(null);
      setView(v);
      return v;
    } catch (err) {
      if (seq !== refreshSeq.current) return null;
      setRefreshError(message(err, "Could not load this pull request"));
      if (++failures.current >= MAX_POLL_FAILURES) setPollStopped(true);
      return null;
    }
  }, [base]);

  const queue = useCallback(
    async (body: { rerun?: boolean }) => {
      setQueued(true);
      try {
        await postJson<ClassificationView>(`${base}/classify`, body);
      } catch (err) {
        setQueued(false);
        setBanner(message(err, "Could not queue the classification"));
        return;
      }
      await refresh();
    },
    [base, refresh],
  );

  const classify = useCallback((rerun?: boolean) => queue(rerun === undefined ? {} : { rerun }), [queue]);

  /** Loads the PR and queues a first classification when it has none. */
  const load = useCallback(async () => {
    const v = await refresh();
    if (v && !v.classification && !autoQueued.current) {
      autoQueued.current = true;
      void queue({});
    }
  }, [refresh, queue]);

  useEffect(() => {
    void load();
  }, [load]);

  const c = view?.classification ?? null;
  const polling = active(c) || (queued && c === null);
  useEffect(() => {
    if (!polling || pollStopped) return;
    const id = setInterval(() => void refresh(), pollMs);
    return () => clearInterval(id);
  }, [polling, pollStopped, refresh, pollMs]);

  const resultId = c?.status === "done" ? c.id : null;
  const stale = c?.stale ?? false;
  useEffect(() => {
    setDiff(null);
    if (resultId === null || stale) return;
    let cancelled = false;
    getText(`${base}/diff`).then(
      (t) => !cancelled && setDiff(parseDiffText(t)),
      (err: unknown) => {
        if (cancelled) return;
        setDiff([]);
        setBanner(`Could not load the diff: ${message(err, "request failed")}`);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [resultId, stale, base]);

  // GitHub review comments, reloaded when the head moves.
  const headSha = view?.pull.headSha ?? null;
  useEffect(() => {
    setReviewComments([]);
    setCommentsFailed(false);
    if (headSha === null) return;
    let cancelled = false;
    getJson<ReviewComment[]>(`${base}/comments`).then(
      (cs) => !cancelled && setReviewComments(cs),
      // Secondary to the review, so a failure is a quiet note rather than an alert.
      () => !cancelled && setCommentsFailed(true),
    );
    return () => {
      cancelled = true;
    };
  }, [base, headSha]);
  const commentsByFile = useMemo(() => {
    const byFile = new Map<string, ReviewComment[]>();
    for (const c of reviewComments) byFile.set(c.path, [...(byFile.get(c.path) ?? []), c]);
    return byFile;
  }, [reviewComments]);

  useEffect(() => {
    activeResult.current = resultId;
    applyFeedback({});
    setFeedbackError(null);
    if (resultId === null) return;
    let cancelled = false;
    getJson<FeedbackView>(`/api/classifications/${resultId}/feedback`).then(
      (f) => {
        if (cancelled) return;
        applyFeedback(f);
        // Cards already marked reviewed start folded, as if just checked.
        const reviewed = Object.keys(f).filter((fp) => f[fp]!.mine.reviewed);
        if (reviewed.length > 0) setFolded((prev) => new Set([...prev, ...reviewed]));
      },
      (err: unknown) => {
        if (!cancelled) setFeedbackError(`Could not load feedback: ${message(err, "request failed")}`);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [resultId, feedbackAttempt, applyFeedback]);

  const setFold = useCallback((fingerprint: string, fold: boolean) => {
    setFolded((f) => {
      if (f.has(fingerprint) === fold) return f;
      const next = new Set(f);
      if (fold) next.add(fingerprint);
      else next.delete(fingerprint);
      return next;
    });
  }, []);
  /** Saves run one at a time, each building its body from the latest feedback, so the last response always wins. */
  const send = useCallback(
    (build: (current: FeedbackView) => FeedbackBody | null): Promise<void> => {
      if (resultId === null) return Promise.resolve();
      const run = async () => {
        if (activeResult.current !== resultId) return;
        const body = build(feedbackRef.current);
        if (!body) return;
        // Reviewed cards fold out of the way; unchecking opens them back up.
        if (body.kind === "reviewed") setFold(body.fingerprint, body.reviewed);
        try {
          const next = await postJson<FeedbackView>(`/api/classifications/${resultId}/feedback`, body);
          if (activeResult.current === resultId) applyFeedback(next);
        } catch (err) {
          setBanner(message(err, "Could not save feedback"));
          throw err;
        }
      };
      const result = saves.current.then(run);
      saves.current = result.catch(() => undefined);
      return result;
    },
    [resultId, applyFeedback, setFold],
  );
  const save = useCallback((b: FeedbackBody) => send(() => b), [send]);

  const hunks = c?.result?.hunks ?? NO_HUNKS;
  const presentKinds = new Set<InlineKind>([
    ...(hunks.some((h) => h.agentComments.length) ? (["review"] as const) : []),
    ...(hunks.some((h) => h.explanations.length) ? (["explain"] as const) : []),
    ...(reviewComments.length ? (["github"] as const) : []),
  ]);
  // Each tier lists its hunks from most to least risky.
  const byTier = useMemo(() => {
    const ranked = byRisk(hunks);
    const tier = (t: 1 | 2 | 3) => ranked.filter((r) => r.hunk.tier === t);
    return { 1: tier(1), 2: tier(2), 3: tier(3) };
  }, [hunks]);
  const t1Ids = useMemo(() => byTier[1].map((r) => `hunk-${r.hunk.fingerprint}`), [byTier]);
  const rowsByFingerprint = useMemo(
    () => (diff === null ? null : new Map(hunks.map((h) => [h.fingerprint, mapHunkDiff(diff, h)]))),
    [diff, hunks],
  );
  const toggle = useCallback(
    (id: string) => {
      const fingerprint = id.replace(/^hunk-/, "");
      void send((current) =>
        current[fingerprint] ? { kind: "reviewed", fingerprint, reviewed: !current[fingerprint].mine.reviewed } : null,
      ).catch(() => {});
    },
    [send],
  );
  const toggleFold = useCallback((id: string) => {
    const fingerprint = id.replace(/^hunk-/, "");
    setFolded((f) => {
      const next = new Set(f);
      if (!next.delete(fingerprint)) next.add(fingerprint);
      return next;
    });
  }, []);
  const { focused, setFocused } = useCardKeys(t1Ids, toggle, toggleFold);
  const toggleShown = (kind: InlineKind, on: boolean) => {
    setShown((s) => ({ ...s, [kind]: on }));
    saveShown(kind, on);
  };

  const retry = () => {
    failures.current = 0;
    setPollStopped(false);
    void load();
  };
  const retryButton = (
    <>
      {" "}
      <button type="button" onClick={retry}>
        Retry
      </button>
    </>
  );

  if (!view) {
    const error = banner ?? refreshError;
    return error ? (
      <div className="banner error" role="alert">
        {error}
        {retryButton}
      </div>
    ) : (
      <p>Loading...</p>
    );
  }
  const { pull, policy } = view;
  const card = ({ hunk: h, risk }: { hunk: HunkResult; risk: Risk }, reviewable: boolean) => (
    <HunkCard
      key={h.fingerprint}
      hunk={h}
      risk={risk}
      reviewComments={commentsByFile.get(h.file) ?? NO_COMMENTS}
      rows={rowsByFingerprint?.get(h.fingerprint) ?? null}
      diffStale={stale}
      entry={feedback[h.fingerprint]}
      lineUrl={(start, end) => githubFileUrl(pull.url, c?.headSha ?? pull.headSha, h.file, start, end)}
      reviewable={reviewable}
      focused={focused === `hunk-${h.fingerprint}`}
      shown={shown}
      folded={folded.has(h.fingerprint)}
      onFold={() => toggleFold(`hunk-${h.fingerprint}`)}
      onFocus={() => setFocused(`hunk-${h.fingerprint}`)}
      save={save}
    />
  );
  const reviewed = byTier[1].filter((r) => feedback[r.hunk.fingerprint]?.mine.reviewed).length;
  const filesUrl = githubFilesUrl(pull.url);

  return (
    <section>
      <h1>{pull.title}</h1>
      <p className="muted">
        {owner}/{repo}#{pull.number} · {pull.headSha.slice(0, 7)}
        {c?.counts && ` · ${c.counts.t1} T1 · ${c.counts.t2} T2 · ${c.counts.t3} T3`}
        {c && ` · policy ${c.policyHash.slice(0, 12)} · core ${c.coreVersion}`}
        {filesUrl && (
          <>
            {" "}
            ·{" "}
            <a href={filesUrl} target="_blank" rel="noreferrer">
              Open in GitHub
            </a>
          </>
        )}
        {c && !active(c) && (
          <>
            {" "}
            ·{" "}
            <button type="button" onClick={() => void classify(!c.stale)}>
              Re-run
            </button>
          </>
        )}
      </p>
      {banner && (
        <div className="banner error" role="alert">
          {banner}{" "}
          <button type="button" onClick={() => setBanner(null)}>
            Dismiss
          </button>
        </div>
      )}
      {feedbackError && (
        <div className="banner error" role="alert">
          {feedbackError}{" "}
          <button type="button" onClick={() => setFeedbackAttempt((a) => a + 1)}>
            Retry
          </button>
        </div>
      )}
      {refreshError && (
        <div className="banner error" role="alert">
          {refreshError}
          {(pollStopped || !polling) && retryButton}
        </div>
      )}
      {commentsFailed && <p className="muted">GitHub review comments could not be loaded.</p>}
      {!policy.ok && <div className="banner error">Invalid .focal.yml on the base branch: {policy.error}</div>}
      {c?.stale && (
        <div className="banner">
          Classified for an older version of this PR, policy or Focal. Re-run for the current one.
        </div>
      )}
      {c?.result?.degraded.map((d) => (
        <span key={d} className="badge">
          {DEGRADED[d] ?? d}
        </span>
      ))}
      {c?.result?.summary && <p>{c.result.summary}</p>}

      {!c && !queued ? (
        <p>
          Not classified{" "}
          <button type="button" onClick={() => void classify()}>
            Classify
          </button>
        </p>
      ) : !c || active(c) ? (
        <p>Classifying{c?.status === "running" ? "" : " (queued)"}...</p>
      ) : c.status === "failed" ? (
        <div className="banner error">
          {c.error ?? "Classification failed"}{" "}
          <button type="button" onClick={() => void classify(true)}>
            Retry
          </button>
        </div>
      ) : hunks.length === 0 ? (
        <p>No changes to classify.</p>
      ) : (
        <>
          {byTier[1].length === 0 && byTier[2].length === 0 && <div className="banner ok">Low tier only</div>}
          <p className="fold-all">
            <button type="button" onClick={() => setFolded(new Set(hunks.map((h) => h.fingerprint)))}>
              Fold all
            </button>{" "}
            <button type="button" onClick={() => setFolded(new Set())}>
              Expand all
            </button>
            <InlineToggles shown={shown} present={presentKinds} onChange={toggleShown} />
          </p>
          {byTier[1].length > 0 && (
            <section aria-label="Tier 1" role="region">
              <h2>Tier 1</h2>
              <p>
                Reviewed {reviewed}/{byTier[1].length}
              </p>
              {byTier[1].map((r) => card(r, true))}
            </section>
          )}
          {([2, 3] as const).map(
            (t) =>
              byTier[t].length > 0 && (
                <details key={t} role="region" aria-label={`Tier ${t}`}>
                  <summary>
                    Tier {t} ({byTier[t].length})
                  </summary>
                  {byTier[t].map((r) => card(r, false))}
                </details>
              ),
          )}
        </>
      )}
    </section>
  );
}
