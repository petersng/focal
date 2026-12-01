/** Storage key for a repo: GitHub names are case-insensitive. */
export const repoKey = (owner: string, repo: string) => `${owner}/${repo}`.toLowerCase();

/** Splits a stored `owner/repo` key back into its owner and repo. */
export function splitRepoKey(key: string): [owner: string, repo: string] {
  const [owner = "", repo = ""] = key.split("/");
  return [owner, repo];
}
