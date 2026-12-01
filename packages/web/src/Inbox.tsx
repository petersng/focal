import type { ClassificationSummary, ClassificationView, PullRow, RepoView } from "@focal-review/server/api";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { ApiError, getJson, postJson } from "./api.js";
import {
  filterRows,
  loadSelection,
  prPath,
  REPO_BATCH,
  saveSelection,
  sortRows,
  type InboxRow,
} from "./inbox-model.js";
import { MAX_POLL_FAILURES } from "./polling.js";

const DEFAULT_POLL_MS = 3000;

function Status({ c, busy, onClassify }: { c: ClassificationSummary | null; busy: boolean; onClassify: () => void }) {
  if (!c)
    return (
      <>
        <span className="muted">Not classified</span>{" "}
        <button type="button" disabled={busy} onClick={onClassify}>
          Classify
        </button>
      </>
    );
  if (c.status === "queued") return <span>Queued</span>;
  if (c.status === "running") return <span>Classifying</span>;
  if (c.status === "failed") return <span className="t1">Failed</span>;
  const counts = c.counts ? `${c.counts.t1} T1 · ${c.counts.t2} T2 · ${c.counts.t3} T3` : "";
  return (
    <span>
      {counts} {c.stale && <span className="badge">stale</span>}
    </span>
  );
}

/** Open pull requests across the selected repositories, with filters and one-click classification. */
export function Inbox({ pollMs = DEFAULT_POLL_MS }: { pollMs?: number }) {
  const [repos, setRepos] = useState<string[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [rows, setRows] = useState<Record<string, InboxRow[]>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<string[]>([]);
  const requested = useRef(new Set<string>());
  const failures = useRef<Record<string, number>>({});
  const [banner, setBanner] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [author, setAuthor] = useState("");
  const [showDrafts, setShowDrafts] = useState(false);

  useEffect(() => {
    getJson<RepoView[]>("/api/repos").then(
      (list) => {
        const all = list.map((r) => r.fullName);
        setRepos(all);
        setSelected(loadSelection(all));
      },
      (err: unknown) => setBanner(err instanceof ApiError ? err.message : "Could not load repositories"),
    );
  }, []);

  /** Loads a repo's pulls, dropping the result when the repo was deselected meanwhile. */
  const loadRepo = useCallback(async (repo: string) => {
    try {
      const pulls = await getJson<PullRow[]>(`/api/repos/${repo}/pulls`);
      if (!requested.current.has(repo)) return;
      failures.current[repo] = 0;
      setRows((prev) => ({ ...prev, [repo]: pulls.map((p) => ({ ...p, repo })) }));
      setErrors(({ [repo]: _, ...rest }) => rest);
    } catch (err) {
      if (!requested.current.has(repo)) return;
      failures.current[repo] = (failures.current[repo] ?? 0) + 1;
      setErrors((prev) => ({ ...prev, [repo]: err instanceof ApiError ? err.message : "Request failed" }));
    }
  }, []);

  useEffect(() => {
    const fresh = selected.filter((r) => !requested.current.has(r));
    fresh.forEach((r) => requested.current.add(r));
    void (async () => {
      for (let i = 0; i < fresh.length; i += REPO_BATCH) {
        await Promise.all(fresh.slice(i, i + REPO_BATCH).map(loadRepo));
      }
    })();
  }, [selected, loadRepo]);

  const visible = useMemo(() => selected.flatMap((r) => rows[r] ?? []), [selected, rows]);

  // Refresh repos that have queued or running jobs, giving up on a repo after repeated failures.
  useEffect(() => {
    const active = [
      ...new Set(
        visible
          .filter((r) => r.classification && ["queued", "running"].includes(r.classification.status))
          .map((r) => r.repo),
      ),
    ];
    if (!active.length) return;
    const id = setInterval(
      () =>
        active.forEach((r) => {
          if ((failures.current[r] ?? 0) < MAX_POLL_FAILURES) void loadRepo(r);
        }),
      pollMs,
    );
    return () => clearInterval(id);
  }, [visible, loadRepo, pollMs]);

  const classify = async (row: InboxRow) => {
    const key = `${row.repo}#${row.number}`;
    setPending((p) => [...p, key]);
    try {
      const c = await postJson<ClassificationView>(`/api/repos/${row.repo}/pulls/${row.number}/classify`, {});
      setRows((prev) => ({
        ...prev,
        [row.repo]: (prev[row.repo] ?? []).map((r) =>
          r.number === row.number
            ? { ...r, classification: { id: c.id, status: c.status, stale: false, counts: c.counts } }
            : r,
        ),
      }));
    } catch (err) {
      setBanner(err instanceof ApiError ? err.message : "Could not queue the classification");
    } finally {
      setPending((p) => p.filter((k) => k !== key));
    }
  };

  const toggleRepo = (repo: string) => {
    if (selected.includes(repo)) {
      requested.current.delete(repo);
      delete failures.current[repo];
      setRows(({ [repo]: _rows, ...rest }) => rest);
      setErrors(({ [repo]: _err, ...rest }) => rest);
    }
    const next = selected.includes(repo) ? selected.filter((r) => r !== repo) : [...selected, repo];
    setSelected(next);
    saveSelection(next);
  };

  const retryRepo = (repo: string) => {
    requested.current.add(repo);
    failures.current[repo] = 0;
    void loadRepo(repo);
  };

  const loading = selected.some((r) => !rows[r] && !errors[r]);
  const shown = sortRows(filterRows(visible, { text, author, showDrafts }));
  const authors = [...new Set(visible.map((r) => r.author))].sort();

  return (
    <section>
      <h1>Open pull requests</h1>
      {banner && (
        <div className="banner error" role="alert">
          {banner}{" "}
          <button type="button" onClick={() => setBanner(null)}>
            Dismiss
          </button>
        </div>
      )}
      <div className="filters">
        <details>
          <summary>Repositories ({selected.length})</summary>
          {(repos ?? []).map((r) => (
            <label key={r}>
              <input type="checkbox" checked={selected.includes(r)} onChange={() => toggleRepo(r)} /> {r}
            </label>
          ))}
        </details>
        <input
          aria-label="Filter by title or number"
          placeholder="Filter by title or #number"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <select aria-label="Author" value={author} onChange={(e) => setAuthor(e.target.value)}>
          <option value="">All authors</option>
          {authors.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <label>
          <input type="checkbox" checked={showDrafts} onChange={(e) => setShowDrafts(e.target.checked)} /> Show drafts
        </label>
      </div>
      {Object.entries(errors)
        .filter(([repo]) => selected.includes(repo))
        .map(([repo, msg]) => (
          <div key={repo} className="banner error">
            Could not load {repo}: {msg}{" "}
            <button type="button" onClick={() => retryRepo(repo)}>
              Retry
            </button>
          </div>
        ))}
      {repos === null || loading ? (
        <p>Loading...</p>
      ) : shown.length === 0 ? (
        <p>No open pull requests match.</p>
      ) : (
        <table className="inbox">
          <tbody>
            {shown.map((r) => (
              <tr key={`${r.repo}#${r.number}`}>
                <td className="muted">{r.repo}</td>
                <td>
                  <Link to={prPath(r)}>{r.title}</Link> <span className="muted">#{r.number}</span>
                  {r.draft && <span className="badge">draft</span>}
                </td>
                <td>{r.author}</td>
                <td className="muted">{new Date(r.updatedAt).toLocaleString()}</td>
                <td>
                  <Status
                    c={r.classification}
                    busy={pending.includes(`${r.repo}#${r.number}`)}
                    onClassify={() => void classify(r)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
