const MAX_SNIPPET = 40;
const IDENT_CHAR = /[\w$]/;

/**
 * Describes a regex match for a reason: the matched text widened to the whole surrounding identifier,
 * stripped of control characters and trimmed to 40 chars.
 * @param text Text that was matched against.
 * @param match Result of `exec` on `text`.
 */
export function matchSnippet(text: string, match: RegExpExecArray): string {
  let start = match.index;
  let end = start + match[0].length;
  for (let i = 0; i < MAX_SNIPPET && start > 0 && IDENT_CHAR.test(text[start - 1]!); i++) start--;
  for (let i = 0; i < MAX_SNIPPET && end < text.length && IDENT_CHAR.test(text[end]!); i++) end++;
  return text
    .slice(start, end)
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .replace(/[\s(]+$/, "")
    .trim()
    .slice(0, MAX_SNIPPET);
}
