import { describe, expect, it } from "vitest";
import { redact } from "../src/redact.js";

describe("redact", () => {
  it("replaces every secret occurrence", () => {
    expect(redact("token gho_abc in gho_abc header", ["gho_abc"])).toBe("token *** in *** header");
  });
  it("ignores empty secrets", () => {
    expect(redact("abc", [""])).toBe("abc");
  });
});
