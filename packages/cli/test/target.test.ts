import { describe, expect, it } from "vitest";
import { parsePrArg, parseRemoteUrl, resolveTarget, type TargetSources } from "../src/target.js";

describe("parsePrArg", () => {
  it.each([
    ["123", { repo: null, pr: 123 }],
    ["acme/api#45", { repo: "acme/api", pr: 45 }],
    ["https://github.com/acme/api/pull/7", { repo: "acme/api", pr: 7 }],
    ["https://github.com/acme/api/pull/7/files", { repo: "acme/api", pr: 7 }],
  ])("%s", (arg, expected) => {
    expect(parsePrArg(arg)).toEqual(expected);
  });

  it.each([
    "0",
    "-1",
    "abc",
    "a/b#",
    "evil/../x#1",
    "a/..#1",
    "99999999999999999999",
    "-w",
    "https://gitlab.com/a/b/pull/1",
  ])("rejects %s", (arg) => {
    expect(() => parsePrArg(arg)).toThrow(/PR/);
  });
});

describe("parseRemoteUrl", () => {
  it.each([
    ["git@github.com:acme/api.git", "acme/api"],
    ["https://github.com/acme/api.git", "acme/api"],
    ["https://github.com/acme/api", "acme/api"],
    ["ssh://git@github.com/acme/api.git", "acme/api"],
    ["https://gitlab.com/a/b.git", null],
  ])("%s", (url, expected) => {
    expect(parseRemoteUrl(url)).toBe(expected);
  });
});

const sources = (over: Partial<TargetSources> = {}): TargetSources => ({
  prArg: "12",
  env: {},
  gitOrigin: async () => null,
  configRepo: async () => null,
  ...over,
});

describe("resolveTarget", () => {
  it("prefers the arg repo", async () => {
    const t = await resolveTarget(sources({ prArg: "a/b#3", env: { FOCAL_REPO: "c/d" } }));
    expect(t).toEqual({ owner: "a", repo: "b", pr: 3, source: "arg" });
  });

  it("uses --repo when the arg has none", async () => {
    expect(await resolveTarget(sources({ repoFlag: "a/b" }))).toMatchObject({ owner: "a", repo: "b", source: "arg" });
  });

  it("rejects a conflicting --repo", async () => {
    await expect(resolveTarget(sources({ prArg: "a/b#3", repoFlag: "c/d" }))).rejects.toThrow(/conflict/i);
  });

  it("falls back to FOCAL_REPO, then git origin, then config", async () => {
    expect(await resolveTarget(sources({ env: { FOCAL_REPO: "e/f" } }))).toMatchObject({ repo: "f", source: "env" });
    expect(await resolveTarget(sources({ gitOrigin: async () => "git@github.com:g/h.git" }))).toMatchObject({
      repo: "h",
      source: "git",
    });
    expect(await resolveTarget(sources({ configRepo: async () => "i/j" }))).toMatchObject({
      repo: "j",
      source: "config",
    });
  });

  it("does not consult later sources once one matches", async () => {
    let called = false;
    await resolveTarget(sources({ env: { FOCAL_REPO: "e/f" }, gitOrigin: async () => ((called = true), null) }));
    expect(called).toBe(false);
  });

  it("names every source when nothing resolves", async () => {
    await expect(resolveTarget(sources())).rejects.toThrow(/FOCAL_REPO.*origin.*config/s);
  });

  it("rejects an invalid FOCAL_REPO", async () => {
    await expect(resolveTarget(sources({ env: { FOCAL_REPO: "../x" } }))).rejects.toThrow(/FOCAL_REPO/);
  });
});
