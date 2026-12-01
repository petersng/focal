import { describe, expect, it } from "vitest";
import { CliError, usage } from "../src/errors.js";

describe("CliError", () => {
  it("carries an exit code", () => {
    expect(new CliError("bad policy", 2).exitCode).toBe(2);
    expect(usage("bad arg")).toMatchObject({ message: "bad arg", exitCode: 1 });
  });

  it("can import core through the source condition", async () => {
    const core = await import("@focal-review/core");
    expect(typeof core.classify).toBe("function");
  });
});
