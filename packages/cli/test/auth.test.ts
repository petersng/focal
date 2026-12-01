import { describe, expect, it, vi } from "vitest";
import { resolveToken } from "../src/auth.js";

describe("resolveToken", () => {
  it("prefers GITHUB_TOKEN, then GH_TOKEN", async () => {
    const exec = vi.fn();
    expect(await resolveToken({ GITHUB_TOKEN: "a", GH_TOKEN: "b" }, exec)).toBe("a");
    expect(await resolveToken({ GH_TOKEN: "b" }, exec)).toBe("b");
    expect(exec).not.toHaveBeenCalled();
  });

  it("falls back to gh auth token", async () => {
    const exec = vi.fn(async () => "gho_xyz\n");
    expect(await resolveToken({}, exec)).toBe("gho_xyz");
    expect(exec).toHaveBeenCalledWith("gh", ["auth", "token"]);
  });

  it.each([
    [
      "gh missing",
      async () => {
        throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
      },
    ],
    [
      "not logged in",
      async () => {
        throw new Error("exit 1");
      },
    ],
    ["empty output", async () => "  \n"],
  ])("explains how to log in when %s", async (_name, exec) => {
    await expect(resolveToken({}, exec)).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringMatching(/gh auth login.*GITHUB_TOKEN/) as unknown,
    });
  });
});
