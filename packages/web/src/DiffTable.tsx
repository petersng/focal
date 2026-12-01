import type { AgentComment, Explanation, LineRange } from "@focal-review/core";
import type { ReviewComment } from "@focal-review/server/api";
import { useMemo } from "react";
import type { DiffRow } from "./diff.js";
import { highlightRows, type Segment } from "./highlight.js";
import {
  AgentNote,
  commentRanges,
  explanationLine,
  ExplanationNote,
  highlightProps,
  inRanges,
  type LineUrl,
  type OnHighlight,
} from "./AgentNote.js";

/** Whether a GitHub review comment sits on this row: RIGHT comments by new line, LEFT ones by old line. */
export const commentOnRow = (row: DiffRow, c: ReviewComment): boolean =>
  c.line !== null && (c.side === "RIGHT" ? row.newLine === c.line : row.oldLine === c.line);

/** Orders comments so each thread's replies follow its first comment. */
const byThread = (comments: ReviewComment[]) =>
  [...comments].sort((a, b) => (a.inReplyTo ?? a.id) - (b.inReplyTo ?? b.id) || a.createdAt.localeCompare(b.createdAt));

/**
 * Renders diff rows as a syntax highlighted table, with agent comments, explanations and GitHub review comments
 * shown under the lines they refer to.
 * @param file Path of the changed file, which picks the highlighting language.
 * @param reviewComments GitHub review comments on this file.
 * @param explanations AI explanations of the hunk, each under the last line it covers.
 * @param lineUrl Links lines of the file on GitHub, for the AI notes' line ranges.
 * @param highlighted New-file lines to highlight, those of the AI note being hovered.
 * @param onHighlight Called with an AI note's lines while it is hovered or focused.
 */
export function DiffTable({
  rows,
  comments,
  file,
  reviewComments = [],
  explanations = [],
  lineUrl,
  highlighted = [],
  onHighlight = () => {},
}: {
  rows: DiffRow[];
  comments: AgentComment[];
  file: string;
  reviewComments?: ReviewComment[];
  explanations?: Explanation[];
  lineUrl: LineUrl;
  highlighted?: LineRange[];
  onHighlight?: OnHighlight;
}) {
  const segments = useMemo(() => highlightRows(rows, file), [rows, file]);
  if (!rows.length) return <p className="muted">No diff available.</p>;
  return (
    <div className="diff-wrap">
      <table className="diff">
        <tbody>
          {rows.map((r, i) => (
            <DiffLine
              key={i}
              row={r}
              segments={segments[i] ?? null}
              comments={r.newLine === null ? [] : comments.filter((c) => c.line === r.newLine)}
              reviewComments={byThread(reviewComments.filter((c) => commentOnRow(r, c)))}
              explanations={r.newLine === null ? [] : explanations.filter((e) => explanationLine(e) === r.newLine)}
              lineUrl={lineUrl}
              lit={inRanges(r.newLine, highlighted)}
              onHighlight={onHighlight}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DiffLine({
  row,
  segments,
  comments,
  reviewComments,
  explanations,
  lineUrl,
  lit,
  onHighlight,
}: {
  row: DiffRow;
  segments: Segment[] | null;
  comments: AgentComment[];
  reviewComments: ReviewComment[];
  explanations: Explanation[];
  lineUrl: LineUrl;
  lit: boolean;
  onHighlight: OnHighlight;
}) {
  const sign = row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ";
  return (
    <>
      <tr className={`d-${row.kind}${lit ? " lit" : ""}`}>
        <td className="ln">{row.oldLine ?? ""}</td>
        <td className="ln">{row.newLine ?? ""}</td>
        <td className="code">
          {row.kind === "gap" || row.kind === "more" ? (
            row.text
          ) : (
            <>
              <span className="sign">{sign}</span>
              {segments
                ? segments.map((s, i) => (
                    <span key={i} className={s.className || undefined}>
                      {s.text}
                    </span>
                  ))
                : row.text}
            </>
          )}
        </td>
      </tr>
      {reviewComments.map((c) => (
        <tr key={`gh-${c.id}`} className={`gh-comment${c.inReplyTo === null ? "" : " reply"}`}>
          <td colSpan={3}>
            <div className="gh-meta">
              <strong>{c.author}</strong>{" "}
              <a href={c.url} target="_blank" rel="noreferrer" className="muted">
                on GitHub
              </a>
            </div>
            <div className="gh-body">{c.body}</div>
          </td>
        </tr>
      ))}
      {explanations.map((e, i) => (
        <tr key={`ex-${i}`} className="explain-note" {...highlightProps(e.ranges, onHighlight)}>
          <td colSpan={3}>
            <ExplanationNote explanation={e} lineUrl={lineUrl} />
          </td>
        </tr>
      ))}
      {comments.map((c, i) => (
        <tr key={i} className="inline-comment" {...highlightProps(commentRanges(c), onHighlight)}>
          <td colSpan={3}>
            <span className="badge">AI</span> <AgentNote comment={c} lineUrl={lineUrl} />
          </td>
        </tr>
      ))}
    </>
  );
}
