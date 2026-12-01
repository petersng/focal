const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

/** The PR's "Files changed" tab, or null for anything that is not a plain GitHub PR URL. */
export const githubFilesUrl = (prUrl: string): string | null => (PR_URL.test(prUrl) ? `${prUrl}/files` : null);

/** A file at the head SHA with the hunk's lines highlighted, or null for an unexpected PR URL or SHA. */
export function githubFileUrl(prUrl: string, headSha: string, file: string, start: number, end: number): string | null {
  if (!PR_URL.test(prUrl) || !/^[0-9a-f]{7,40}$/i.test(headSha)) return null;
  const repoUrl = prUrl.replace(/\/pull\/\d+$/, "");
  const path = file.split("/").map(encodeURIComponent).join("/");
  return `${repoUrl}/blob/${headSha}/${path}#L${start}-L${end}`;
}
