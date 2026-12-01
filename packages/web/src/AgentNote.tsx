import type { AgentComment, Explanation, LineRange } from "@focal-review/core";
import { Fragment } from "react";
import { SEVERITY_LABELS } from "./labels.js";

/** Builds a link to lines of the hunk's file on GitHub, or null when there is none. */
export type LineUrl = (start: number, end: number) => string | null;

/** "Line 4" or "Lines 4-6, 9", each range linked to GitHub when possible. Renders nothing without ranges. */
function LineRefs({ ranges, lineUrl }: { ranges: LineRange[]; lineUrl: LineUrl }) {
  if (!ranges.length) return null;
  const single = ranges.length === 1 && ranges[0]!.start === ranges[0]!.end;
  return (
    <span className="note-lines">
      {single ? "Line" : "Lines"}
      {ranges.map((r, i) => {
        const text = r.start === r.end ? `${r.start}` : `${r.start}-${r.end}`;
        const url = lineUrl(r.start, r.end);
        return (
          <Fragment key={i}>
            {i > 0 ? ", " : " "}
            {url ? (
              <a href={url} target="_blank" rel="noreferrer">
                {text}
              </a>
            ) : (
              text
            )}
          </Fragment>
        );
      })}
    </span>
  );
}

/** The lines an AI review note covers. Comments stored before ranges existed fall back to their single line. */
export const commentRanges = (comment: AgentComment): LineRange[] =>
  comment.ranges.length || comment.line === null ? comment.ranges : [{ start: comment.line, end: comment.line }];

/** Whether a new-file line falls in any of the ranges. */
export const inRanges = (line: number | null, ranges: LineRange[]): boolean =>
  line !== null && ranges.some((r) => line >= r.start && line <= r.end);

/** Called with the lines a note covers while it is hovered or focused, and with none once it is left. */
export type OnHighlight = (ranges: LineRange[]) => void;

/** Event handlers for a note's container that highlight the note's lines while it is hovered or focused. */
export const highlightProps = (ranges: LineRange[], onHighlight: OnHighlight) => ({
  onMouseEnter: () => onHighlight(ranges),
  onMouseLeave: () => onHighlight([]),
  onFocus: () => onHighlight(ranges),
  onBlur: () => onHighlight([]),
});

/** An AI review note: its severity, the lines to review (linked to GitHub when possible) and its text. */
export function AgentNote({ comment, lineUrl }: { comment: AgentComment; lineUrl: LineUrl }) {
  return (
    <>
      <span className={`sev sev-${comment.severity}`}>{SEVERITY_LABELS[comment.severity]}</span>{" "}
      <LineRefs ranges={commentRanges(comment)} lineUrl={lineUrl} /> {comment.body}
    </>
  );
}

/** The diff line an explanation sits under: the last line it covers, so it follows the code it describes. */
export const explanationLine = (e: Explanation): number | null => e.ranges.at(-1)?.end ?? null;

/** An AI explanation of what a section of the hunk does, with the lines it covers. */
export function ExplanationNote({ explanation, lineUrl }: { explanation: Explanation; lineUrl: LineUrl }) {
  return (
    <>
      <span className="badge explain-badge">Explains</span> <LineRefs ranges={explanation.ranges} lineUrl={lineUrl} />{" "}
      {explanation.body}
    </>
  );
}
