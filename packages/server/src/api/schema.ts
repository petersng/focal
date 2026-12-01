import type { ClassificationResult } from "@focal-review/core";
import { z } from "zod";
import type { PullDetail, ReviewComment } from "../github/types.js";
import type { JobStatus } from "../store/classifications.js";

export type { ClassificationResult, PullDetail, JobStatus, ReviewComment };

export type TierCounts = { t1: number; t2: number; t3: number };

export interface ClassificationSummary {
  id: number;
  status: JobStatus;
  /** True when this result is for an older head, policy or Focal version. */
  stale: boolean;
  counts: TierCounts | null;
}

export interface ClassificationView extends ClassificationSummary {
  error: string | null;
  headSha: string;
  policyHash: string;
  coreVersion: string;
  result: ClassificationResult | null;
  finishedAt: string | null;
}

export interface RepoView {
  fullName: string;
}

export interface PullRow {
  number: number;
  title: string;
  author: string;
  draft: boolean;
  updatedAt: string;
  headSha: string;
  url: string;
  classification: ClassificationSummary | null;
}

export interface PullDetailView {
  pull: PullDetail;
  policy: { ok: boolean; hash: string; error: string | null };
  classification: ClassificationView | null;
}

export const ClassifyBodySchema = z.strictObject({ rerun: z.boolean().default(false) });

export const MAX_ACTIVE_JOBS_PER_USER = 3;

const Fingerprint = z.string().min(1).max(200);

export const FeedbackBodySchema = z.union([
  z
    .strictObject({
      kind: z.literal("vote"),
      fingerprint: Fingerprint,
      vote: z.enum(["up", "down"]),
      correctTier: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
      note: z.string().max(2000).optional(),
    })
    .refine((v) => v.vote === "up" || v.correctTier !== undefined, "A thumbs down needs the correct tier"),
  z.strictObject({ kind: z.literal("reviewed"), fingerprint: Fingerprint, reviewed: z.boolean() }),
]);
export type FeedbackBody = z.infer<typeof FeedbackBodySchema>;

export interface MyFeedback {
  vote: "up" | "down" | null;
  correctTier: 1 | 2 | 3 | null;
  note: string | null;
  reviewed: boolean;
}

/** Per hunk fingerprint: the caller's latest feedback and everyone's latest votes. */
export type FeedbackView = Record<string, { mine: MyFeedback; up: number; down: number }>;
