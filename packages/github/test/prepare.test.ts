import { PolicyError } from "@focal-review/core";
import { describe, expect, it, vi } from "vitest";
import { parseRepoPolicy, preparePr } from "../src/prepare.js";
import type { GitHubSource, PrInfo } from "../src/source.js";

const pr: PrInfo = { title: "T", url: "https://github.com/o/r/pull/1", headSha: "h", baseSha: "b", changedFiles: 1 };

function fakeSource(files: Record<string, string>, opts: { treeFails?: boolean } = {}): GitHubSource {
  return {
    getPr: vi.fn(async () => pr),
    getDiff: vi.fn(async () => "diff --git a/x b/x\n"),
    readFile: vi.fn(async (_o, _r, path, ref) => files[`${ref}:${path}`] ?? null),
    listFiles: vi.fn(async () => {
      if (opts.treeFails) throw Object.assign(new Error("boom"), { status: 500 });
      return ["src/a.ts", "prisma/schema.prisma"];
    }),
  };
}

describe("parseRepoPolicy", () => {
  it("hashes a valid policy and the default policy", () => {
    const a = parseRepoPolicy("version: 1\n");
    const b = parseRepoPolicy(null);
    expect(a.ok && b.ok).toBe(true);
    expect(a.hash).toMatch(/^[0-9a-f]+$/);
  });

  it("returns a stable invalid hash and the message for a bad policy", () => {
    const a = parseRepoPolicy("version: 2\n");
    const b = parseRepoPolicy("version: 2\n");
    expect(a).toMatchObject({ ok: false });
    expect(a.hash).toBe(b.hash);
    expect(a.hash).toMatch(/^invalid-[0-9a-f]{16}$/);
    expect(parseRepoPolicy("version: 3\n").hash).not.toBe(a.hash);
  });
});

describe("preparePr", () => {
  it("reads the policy at the base SHA and files at the head SHA", async () => {
    const gh = fakeSource({ "b:.focal.yml": "version: 1\ndefault_tier: 2\n", "h:src/a.ts": "x" });
    const p = await preparePr(gh, "o", "r", 1);
    expect(p.policy.default_tier).toBe(2);
    expect(await p.readFile("src/a.ts")).toBe("x");
    expect(await p.findFiles("**/*.prisma")).toEqual(["prisma/schema.prisma"]);
  });

  it("uses readPolicy instead of the base branch file", async () => {
    const gh = fakeSource({ "b:.focal.yml": "version: 1\ndefault_tier: 2\n" });
    const p = await preparePr(gh, "o", "r", 1, { readPolicy: async () => "version: 1\ndefault_tier: 1\n" });
    expect(p.policy.default_tier).toBe(1);
  });

  it("throws PolicyError for an invalid policy", async () => {
    await expect(preparePr(fakeSource({ "b:.focal.yml": "version: 9\n" }), "o", "r", 1)).rejects.toBeInstanceOf(
      PolicyError,
    );
  });

  it("returns [] and reports once when listing files fails", async () => {
    const onDiscoveryError = vi.fn();
    const p = await preparePr(fakeSource({}, { treeFails: true }), "o", "r", 1, { onDiscoveryError });
    expect(await p.findFiles("**/a")).toEqual([]);
    expect(await p.findFiles("**/b")).toEqual([]);
    expect(onDiscoveryError).toHaveBeenCalledTimes(1);
  });

  it("starts no GitHub reads once the signal is aborted", async () => {
    const gh = fakeSource({});
    const controller = new AbortController();
    const p = await preparePr(gh, "o", "r", 1, { signal: controller.signal });
    controller.abort(new Error("deadline"));
    await expect(p.readFile("src/a.ts")).rejects.toThrow("deadline");
    await expect(p.findFiles("**")).rejects.toThrow("deadline");
    await expect(preparePr(gh, "o", "r", 1, { signal: controller.signal })).rejects.toThrow("deadline");
    expect(gh.getPr).toHaveBeenCalledTimes(1);
    expect(gh.readFile).toHaveBeenCalledTimes(1);
    expect(gh.listFiles).not.toHaveBeenCalled();
  });
});
