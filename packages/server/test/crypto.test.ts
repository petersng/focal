import { describe, expect, it } from "vitest";
import { createSealer } from "../src/crypto.js";

const sealer = createSealer(Buffer.alloc(32, 1));

describe("createSealer", () => {
  it("round-trips and uses a fresh IV each time", () => {
    const a = sealer.seal("gho_token");
    const b = sealer.seal("gho_token");
    expect(sealer.open(a)).toBe("gho_token");
    expect(a.equals(b)).toBe(false);
    expect(a.includes(Buffer.from("gho_token"))).toBe(false);
  });

  it("rejects tampered data and a different key", () => {
    const sealed = sealer.seal("x");
    sealed[sealed.length - 1]! ^= 1;
    expect(() => sealer.open(sealed)).toThrow();
    expect(() => createSealer(Buffer.alloc(32, 2)).open(sealer.seal("x"))).toThrow();
  });

  it("requires a 32-byte key", () => {
    expect(() => createSealer(Buffer.alloc(16))).toThrow(/32/);
  });
});
