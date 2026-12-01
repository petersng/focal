import { describe, expect, it } from "vitest";
import { formatPrice } from "../src/format";

describe("formatPrice", () => {
  it("formats whole dollars", () => {
    expect(formatPrice(500)).toBe("$5.00");
  });

  it("formats cents", () => {
    expect(formatPrice(1999)).toBe("$19.99");
  });
});
