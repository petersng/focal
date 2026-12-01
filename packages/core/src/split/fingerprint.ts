import { createHash } from "node:crypto";

/**
 * Stable id for a hunk across pushes: same file, symbol and (whitespace-normalized) change.
 * Feedback and review marks attach to this id.
 */
export function fingerprint(h: { file: string; symbol: string | null; changedText: string }): string {
  const normalized = h.changedText.replace(/\s+/g, " ").trim();
  return createHash("sha256")
    .update(`${h.file}\0${h.symbol ?? ""}\0${normalized}`)
    .digest("hex")
    .slice(0, 32);
}
