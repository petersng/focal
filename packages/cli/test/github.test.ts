import { describe, expect, it, vi } from "vitest";
import { toCliError } from "../src/github.js";

const httpError = (status: number, headers: Record<string, string> = {}) =>
  Object.assign(new Error(`HttpError ${status} authorization: token gho_secret`), { status, response: { headers } });

describe("toCliError", () => {
  it("prefers retry-after over the reset header", () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    try {
      const err = httpError(403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "1700000000",
        "retry-after": "60",
      });
      expect(toCliError(err, "o/r#1").message).toBe(
        `GitHub rate limit hit. Resets at ${new Date(1_800_000_060_000).toLocaleString()}.`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [httpError(404), /Not found or no access to o\/r/],
    [httpError(401), /rejected the token/],
    [httpError(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000000" }), /rate limit.*Resets at/],
    [httpError(429, { "retry-after": "60" }), /rate limit.*Resets at/],
    [httpError(403, { "x-ratelimit-remaining": "0" }), /rate limit.*Try again later/],
    [Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND" }), /GitHub request failed/],
  ])("maps %#", (err, msg) => {
    const e = toCliError(err, "o/r#1");
    expect(e.exitCode).toBe(1);
    expect(e.message).toMatch(msg);
    expect(e.message).not.toContain("gho_secret");
  });
});
