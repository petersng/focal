import type { HunkResult, LineRange } from "@focal-review/core";
import type { FeedbackBody, FeedbackView, ReviewComment } from "@focal-review/server/api";
import { useState } from "react";
import type { DiffRow } from "./diff.js";
import {
  AgentNote,
  commentRanges,
  explanationLine,
  ExplanationNote,
  highlightProps,
  type LineUrl,
} from "./AgentNote.js";
import { commentOnRow, DiffTable } from "./DiffTable.js";
import { Feedback } from "./Feedback.js";
import type { InlineShown } from "./inline.js";
import { sourceLabel, whyReview } from "./labels.js";
import type { Risk } from "./risk.js";

export interface HunkCardProps {
  hunk: HunkResult;
  risk: Risk;
  /** GitHub review comments on this hunk's file. */
  reviewComments: ReviewComment[];
  /** Mapped diff rows, or null while the diff loads. */
  rows: DiffRow[] | null;
  /** The classification is for an older head, so its line numbers no longer match the live diff. */
  diffStale: boolean;
  entry: FeedbackView[string] | undefined;
  /** Links lines of this hunk's file on GitHub. */
  lineUrl: LineUrl;
  reviewable: boolean;
  focused: boolean;
  /** Which kinds of inline note to show. Hidden GitHub comments still count in the header badge. */
  shown: InlineShown;
  /** Only the header shows when folded. */
  folded: boolean;
  onFold: () => void;
  onFocus: () => void;
  save: (b: FeedbackBody) => Promise<void>;
}

/**
 * One classified hunk: risk score, why it needs review, AI review notes and explanations, how it was scored, diff,
 * feedback and, for tier 1, a reviewed checkbox. Folding hides everything below the header and the why line.
 */
export function HunkCard({
  hunk,
  risk,
  reviewComments,
  rows,
  diffStale,
  entry,
  lineUrl,
  reviewable,
  focused,
  shown,
  folded,
  onFold,
  onFocus,
  save,
}: HunkCardProps) {
  // Lines of the AI note being hovered, highlighted in the diff.
  const [highlighted, setHighlighted] = useState<LineRange[]>([]);
  const loc = hunk.startLine === 0 ? `${hunk.file} (deleted)` : `${hunk.file}:${hunk.startLine}-${hunk.endLine}`;
  // Context rows can belong to a neighbouring hunk too, so only those inside this hunk's range count.
  const ownRow = (r: DiffRow) =>
    r.kind !== "context" || hunk.startLine === 0 || (r.newLine! >= hunk.startLine && r.newLine! <= hunk.endLine);
  const onHunk =
    rows && !diffStale ? reviewComments.filter((c) => rows.some((r) => ownRow(r) && commentOnRow(r, c))) : [];
  const fileUrl = hunk.startLine === 0 ? null : lineUrl(hunk.startLine, hunk.endLine);
  const why = whyReview(hunk);
  const scoring = hunk.reasons.filter((r) => r !== why);
  const inDiff = (line: number | null) => line !== null && !!rows?.some((r) => r.newLine === line);
  const agentComments = shown.review ? hunk.agentComments : [];
  const unlined = agentComments.filter((c) => !inDiff(c.line));
  const explanations = shown.explain ? hunk.explanations : [];
  // Wait for the diff before listing explanations off it, so they don't jump into the table once it loads.
  const unplaced =
    rows === null && !diffStale ? [] : explanations.filter((e) => diffStale || !inDiff(explanationLine(e)));
  return (
    <article
      id={`hunk-${hunk.fingerprint}`}
      aria-current={focused ? "true" : undefined}
      className={`card${focused ? " focused" : ""}`}
      onClick={onFocus}
    >
      <header>
        <button
          type="button"
          className="fold"
          aria-expanded={!folded}
          aria-label={folded ? `Expand ${loc}` : `Fold ${loc}`}
          onClick={onFold}
        >
          {folded ? "▸" : "▾"}
        </button>
        <span
          className={`risk ${risk.score >= 70 ? "risk-high" : risk.score >= 40 ? "risk-mid" : "risk-low"}`}
          title={risk.parts.join("\n") || "No risk factors"}
          aria-label={`Risk ${risk.score} of 100`}
        >
          {risk.score}
        </span>
        {fileUrl ? (
          <a href={fileUrl} target="_blank" rel="noreferrer">
            {loc}
          </a>
        ) : (
          <span>{loc}</span>
        )}
        {hunk.symbol && <span className="muted"> · {hunk.symbol}()</span>}
        {onHunk.length > 0 && (
          <span className="badge" title="GitHub review comments on these lines">
            💬 {onHunk.length}
          </span>
        )}
        {reviewable && entry && (
          <label className="reviewed">
            <input
              type="checkbox"
              aria-label="Mark reviewed"
              checked={entry.mine.reviewed}
              onChange={(e) =>
                void save({ kind: "reviewed", fingerprint: hunk.fingerprint, reviewed: e.target.checked }).catch(
                  () => {},
                )
              }
            />{" "}
            Reviewed
          </label>
        )}
      </header>
      {why && (
        <p className="why">
          <strong>Why review:</strong> {why.detail}
        </p>
      )}
      {!folded && (
        <>
          {unlined.length > 0 && (
            <div className="ai-notes">
              <span className="badge">AI review</span>
              <ul className="comments">
                {unlined.map((c, i) => (
                  <li key={i} {...highlightProps(commentRanges(c), setHighlighted)}>
                    <AgentNote comment={c} lineUrl={lineUrl} />
                  </li>
                ))}
              </ul>
            </div>
          )}
          {unplaced.length > 0 && (
            <ul className="comments explanations">
              {unplaced.map((e, i) => (
                <li key={i} {...highlightProps(e.ranges, setHighlighted)}>
                  <ExplanationNote explanation={e} lineUrl={lineUrl} />
                </li>
              ))}
            </ul>
          )}
          {scoring.length > 0 && (
            <details className="scoring">
              <summary>How it was scored ({scoring.length})</summary>
              <ul className="reasons">
                {scoring.map((r, i) => (
                  <li key={i}>
                    <span className="badge">{sourceLabel(r.source)}</span> {r.detail}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {diffStale ? (
            <p className="muted">The diff changed since this was classified.</p>
          ) : rows === null ? (
            <p className="muted">Loading diff...</p>
          ) : (
            <DiffTable
              rows={rows}
              comments={agentComments}
              file={hunk.file}
              reviewComments={shown.github ? onHunk : []}
              explanations={explanations}
              lineUrl={lineUrl}
              highlighted={highlighted}
              onHighlight={setHighlighted}
            />
          )}
          {entry && <Feedback fingerprint={hunk.fingerprint} entry={entry} save={save} />}
        </>
      )}
    </article>
  );
}
