import { describe, expect, it, vi } from "vitest";
import { parseIntEnv } from "../../../test/fast-check-setup.js";

describe("parseIntEnv", () => {
  it("returns the fallback silently when unset", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseIntEnv("FOCAL_FC_RUNS", undefined, 200, 1)).toBe(200);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("parses an integer at or above the minimum", () => {
    expect(parseIntEnv("FOCAL_FC_RUNS", "500", 200, 1)).toBe(500);
    expect(parseIntEnv("FOCAL_FC_SEED", "0", 42, 0)).toBe(0);
  });

  it.each([
    ["abc", 1],
    ["0", 1],
    ["-3", 0],
    ["1.5", 0],
    ["", 0],
  ])("warns and falls back for %j with minimum %d", (raw, min) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseIntEnv("FOCAL_FC_RUNS", raw, 200, min)).toBe(200);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
