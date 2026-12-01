import { describe, expect, it } from "vitest";
import { safeStorage } from "../src/storage.js";

describe("safeStorage", () => {
  it("reads and writes the wrapped storage", () => {
    const store = safeStorage(() => localStorage);
    store.set("k", "v");
    expect(store.get("k")).toBe("v");
  });

  it("reads null and drops writes when storage is blocked", () => {
    const store = safeStorage(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(() => store.set("k", "v")).not.toThrow();
    expect(store.get("k")).toBeNull();
  });
});
