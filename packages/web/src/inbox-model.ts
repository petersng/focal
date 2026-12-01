import type { PullRow } from "@focal-review/server/api";
import { localStore } from "./storage.js";

/** A pull request row tagged with its `owner/name` repository. */
export type InboxRow = PullRow & { repo: string };

/** Number of repositories loaded in parallel, to limit GitHub calls. */
export const REPO_BATCH = 5;
const SELECTION_KEY = "focal.repos";

const currentT1 = (r: InboxRow) =>
  r.classification && !r.classification.stale && r.classification.counts ? r.classification.counts.t1 : 0;

/** Returns a sorted copy: current tier 1 work first, then most recently updated. */
export function sortRows(rows: InboxRow[]): InboxRow[] {
  return [...rows].sort(
    (a, b) =>
      Number(currentT1(b) > 0) - Number(currentT1(a) > 0) ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.repo.localeCompare(b.repo) ||
      a.number - b.number,
  );
}

/** Filters rows by title or `#number` text, exact author and draft visibility. */
export function filterRows(rows: InboxRow[], f: { text: string; author: string; showDrafts: boolean }): InboxRow[] {
  const text = f.text.trim().toLowerCase();
  return rows.filter(
    (r) =>
      (f.showDrafts || !r.draft) &&
      (!f.author || r.author === f.author) &&
      (!text || r.title.toLowerCase().includes(text) || `#${r.number}`.includes(text)),
  );
}

/** The remembered repo selection, limited to repos that still exist; all repos by default. */
export function loadSelection(all: string[]): string[] {
  try {
    const saved: unknown = JSON.parse(localStore.get(SELECTION_KEY) ?? "null");
    if (Array.isArray(saved)) {
      const keep = all.filter((r) => saved.includes(r));
      if (keep.length) return keep;
    }
  } catch {
    // A corrupt selection falls back to all repos.
  }
  return all;
}

/** Remembers the repo selection. Storage errors are ignored. */
export function saveSelection(repos: string[]): void {
  localStore.set(SELECTION_KEY, JSON.stringify(repos));
}

/** Route of a pull request's review page. */
export const prPath = (r: { repo: string; number: number }) => `/${r.repo}/pull/${r.number}`;
