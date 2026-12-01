import { statusOf } from "@focal-review/github";
import { CliError } from "./errors.js";

/**
 * Maps a GitHub request failure to a CliError (exit 1). Only the status, rate-limit timing
 * (`retry-after` preferred over `x-ratelimit-reset`) and `context` are used; the original
 * message is never included since it can echo credentials.
 * @param context Short description of the request, e.g. `owner/repo#12`.
 */
export function toCliError(err: unknown, context: string): CliError {
  const status = statusOf(err);
  const headers = (err as { response?: { headers?: Record<string, string | undefined> } })?.response?.headers ?? {};
  if (status === 404) return new CliError(`Not found or no access to ${context}`, 1);
  if (status === 401) return new CliError("GitHub rejected the token (401). Run gh auth login or set GITHUB_TOKEN.", 1);
  if ((status === 403 || status === 429) && (headers["x-ratelimit-remaining"] === "0" || headers["retry-after"])) {
    const reset = Number(headers["x-ratelimit-reset"]);
    const retryAfter = Number(headers["retry-after"]);
    const resetMs = retryAfter > 0 ? Date.now() + retryAfter * 1000 : reset > 0 ? reset * 1000 : undefined;
    const when = resetMs === undefined ? "Try again later." : `Resets at ${new Date(resetMs).toLocaleString()}.`;
    return new CliError(`GitHub rate limit hit. ${when}`, 1);
  }
  return new CliError(`GitHub request failed (${status ?? "network"}): ${context}`, 1);
}
