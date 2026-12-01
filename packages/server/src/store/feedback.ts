import type { Tier } from "@focal-review/core";
import type { FeedbackView } from "../api/schema.js";
import type { Db } from "../db.js";

export interface FeedbackInput {
  classificationId: number;
  fingerprint: string;
  userId: number;
  kind: "vote" | "reviewed";
  vote?: "up" | "down" | undefined;
  correctTier?: Tier | undefined;
  note?: string | undefined;
  reviewed?: boolean | undefined;
}

/** Appends one feedback record; the latest per user, hunk and kind is the current state. */
export async function addFeedback(db: Db, f: FeedbackInput): Promise<void> {
  await db.query(
    `insert into feedback (classification_id, fingerprint, user_id, kind, vote, correct_tier, note, reviewed)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      f.classificationId,
      f.fingerprint,
      f.userId,
      f.kind,
      f.vote ?? null,
      f.correctTier ?? null,
      f.note ?? null,
      f.reviewed ?? null,
    ],
  );
}

interface Row {
  fingerprint: string;
  user_id: string;
  kind: "vote" | "reviewed";
  vote: "up" | "down" | null;
  correct_tier: Tier | null;
  note: string | null;
  reviewed: boolean | null;
}

/**
 * Folds feedback for the given fingerprints only (a re-run may drop hunks).
 * @returns For each fingerprint: the user's latest vote and reviewed state, plus up/down counts over all users' latest votes.
 */
export async function foldFeedback(
  db: Db,
  classificationId: number,
  userId: number,
  fingerprints: string[],
): Promise<FeedbackView> {
  const view: FeedbackView = Object.fromEntries(
    fingerprints.map((fp) => [
      fp,
      { mine: { vote: null, correctTier: null, note: null, reviewed: false }, up: 0, down: 0 },
    ]),
  );
  const { rows } = await db.query<Row>(
    `select distinct on (fingerprint, user_id, kind) fingerprint, user_id, kind, vote, correct_tier, note, reviewed
     from feedback where classification_id = $1 and fingerprint = any($2::text[])
     order by fingerprint, user_id, kind, id desc`,
    [classificationId, fingerprints],
  );
  for (const r of rows) {
    const entry = view[r.fingerprint]!;
    const mine = Number(r.user_id) === userId;
    if (r.kind === "vote") {
      if (r.vote === "up") entry.up++;
      else entry.down++;
      if (mine) entry.mine = { ...entry.mine, vote: r.vote, correctTier: r.correct_tier, note: r.note };
    } else if (mine) {
      entry.mine.reviewed = r.reviewed ?? false;
    }
  }
  return view;
}
