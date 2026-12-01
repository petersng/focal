import { describe, expect, it, vi } from "vitest";
import { createGitHub, MAX_FILE_BYTES, type OctokitLike } from "../src/source.js";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const httpError = (status: number, headers: Record<string, string> = {}) =>
  Object.assign(new Error(`HttpError ${status} authorization: token gho_secret`), { status, response: { headers } });

function fakeOctokit(files: Record<string, unknown>, opts: { delay?: number } = {}) {
  let inFlight = 0;
  let maxInFlight = 0;
  const getContent = vi.fn(async ({ path, ref }: { path: string; ref: string }) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, opts.delay ?? 0));
    inFlight--;
    const key = `${ref}:${path}`;
    if (!(key in files)) throw httpError(404);
    return { data: files[key] };
  });
  const get = vi.fn(async (args: { mediaType?: { format: string } }) =>
    args.mediaType?.format === "diff"
      ? { data: "diff --git a/x b/x\n" }
      : {
          data: {
            title: "T",
            html_url: "https://github.com/o/r/pull/1",
            head: { sha: "h" },
            base: { sha: "b" },
            changed_files: 2,
          },
        },
  );
  const octokit = { rest: { pulls: { get }, repos: { getContent } } } as unknown as OctokitLike;
  return { octokit, getContent, get, maxInFlight: () => maxInFlight };
}

describe("createGitHub", () => {
  it("reads PR info and diff", async () => {
    const { octokit } = fakeOctokit({});
    const gh = createGitHub(octokit);
    expect(await gh.getPr("o", "r", 1)).toEqual({
      title: "T",
      url: "https://github.com/o/r/pull/1",
      headSha: "h",
      baseSha: "b",
      changedFiles: 2,
    });
    expect(await gh.getDiff("o", "r", 1)).toContain("diff --git");
  });

  it("decodes files at the given ref and caches them", async () => {
    const { octokit, getContent } = fakeOctokit({
      "h:a.ts": { type: "file", size: 3, content: b64("abc"), encoding: "base64" },
    });
    const gh = createGitHub(octokit);
    expect(await gh.readFile("o", "r", "a.ts", "h")).toBe("abc");
    expect(await gh.readFile("o", "r", "a.ts", "h")).toBe("abc");
    expect(getContent).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing", {}],
    ["directory", { "h:d": [{ type: "file" }] }],
    ["symlink", { "h:d": { type: "symlink", size: 1, content: b64("x") } }],
    ["submodule", { "h:d": { type: "submodule", size: 0 } }],
    ["too big", { "h:d": { type: "file", size: MAX_FILE_BYTES + 1, content: b64("x") } }],
  ])("treats %s as absent", async (_n, files) => {
    const gh = createGitHub(fakeOctokit(files).octokit);
    expect(await gh.readFile("o", "r", "d", "h")).toBeNull();
  });

  it("limits concurrent content requests", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [
        `h:f${i}`,
        { type: "file", size: 1, content: b64("x"), encoding: "base64" },
      ]),
    );
    const fake = fakeOctokit(files, { delay: 5 });
    const gh = createGitHub(fake.octokit, { concurrency: 8 });
    await Promise.all(Array.from({ length: 30 }, (_, i) => gh.readFile("o", "r", `f${i}`, "h")));
    expect(fake.maxInFlight()).toBeLessThanOrEqual(8);
  });

  it.each([
    ["encoding none", { "h:d": { type: "file", size: 5, content: "", encoding: "none" } }],
    ["missing size", { "h:d": { type: "file", content: b64("x"), encoding: "base64" } }],
  ])("treats %s as absent", async (_n, files) => {
    const gh = createGitHub(fakeOctokit(files).octokit);
    expect(await gh.readFile("o", "r", "d", "h")).toBeNull();
  });

  it("returns an empty string for a genuinely empty file", async () => {
    const gh = createGitHub(fakeOctokit({ "h:d": { type: "file", size: 0, content: "", encoding: "base64" } }).octokit);
    expect(await gh.readFile("o", "r", "d", "h")).toBe("");
  });

  it("decodes base64 with embedded newlines", async () => {
    const wrapped = b64("hello world").replace(/(.{4})/g, "$1\n");
    const gh = createGitHub(
      fakeOctokit({ "h:d": { type: "file", size: 11, content: wrapped, encoding: "base64" } }).octokit,
    );
    expect(await gh.readFile("o", "r", "d", "h")).toBe("hello world");
  });

  it("keys the cache by repo", async () => {
    const { octokit, getContent } = fakeOctokit({
      "h:a": { type: "file", size: 1, content: b64("x"), encoding: "base64" },
    });
    const gh = createGitHub(octokit);
    await gh.readFile("o", "r1", "a", "h");
    await gh.readFile("o", "r2", "a", "h");
    expect(getContent).toHaveBeenCalledTimes(2);
  });

  it("does not deadlock with concurrency 0", async () => {
    const gh = createGitHub(
      fakeOctokit({ "h:a": { type: "file", size: 1, content: b64("x"), encoding: "base64" } }).octokit,
      { concurrency: 0 },
    );
    expect(await gh.readFile("o", "r", "a", "h")).toBe("x");
  });

  it("releases the slot and evicts the cache after a rejection", async () => {
    let fail = true;
    const getContent = vi.fn(async ({ path }: { path: string }) => {
      if (path === "bad" && fail) throw httpError(500);
      return { data: { type: "file", size: 1, content: b64("x"), encoding: "base64" } };
    });
    const octokit = { rest: { repos: { getContent } } } as unknown as OctokitLike;
    const gh = createGitHub(octokit, { concurrency: 1 });
    await expect(gh.readFile("o", "r", "bad", "h")).rejects.toMatchObject({ status: 500 });
    expect(await gh.readFile("o", "r", "ok", "h")).toBe("x");
    fail = false;
    expect(await gh.readFile("o", "r", "bad", "h")).toBe("x");
  });

  it("propagates non-404 errors from readFile", async () => {
    const octokit = {
      rest: {
        repos: {
          getContent: async () => {
            throw httpError(500);
          },
        },
      },
    } as unknown as OctokitLike;
    await expect(createGitHub(octokit).readFile("o", "r", "x", "h")).rejects.toMatchObject({ status: 500 });
  });
});

describe("listFiles", () => {
  const tree = [
    { type: "blob", path: "backend/prisma/schema.prisma" },
    { type: "tree", path: "backend" },
    { type: "commit", path: "vendor/sub" },
    { type: "blob", path: "README.md" },
  ];
  const withTree = (getTree: unknown) => ({ rest: { git: { getTree } } }) as unknown as OctokitLike;

  it("returns blob paths only and caches per ref", async () => {
    const getTree = vi.fn(async () => ({ data: { tree, truncated: false } }));
    const gh = createGitHub(withTree(getTree));
    expect(await gh.listFiles("o", "r", "h")).toEqual(["backend/prisma/schema.prisma", "README.md"]);
    await gh.listFiles("o", "r", "h");
    expect(getTree).toHaveBeenCalledTimes(1);
    expect(getTree).toHaveBeenCalledWith({ owner: "o", repo: "r", tree_sha: "h", recursive: "true" });
    await gh.listFiles("o", "r", "other");
    expect(getTree).toHaveBeenCalledTimes(2);
  });

  it("returns what was listed when the tree is truncated", async () => {
    const getTree = vi.fn(async () => ({ data: { tree, truncated: true } }));
    expect(await createGitHub(withTree(getTree)).listFiles("o", "r", "h")).toHaveLength(2);
  });

  it("evicts the cache after a rejection", async () => {
    let fail = true;
    const getTree = vi.fn(async () => {
      if (fail) throw httpError(500);
      return { data: { tree, truncated: false } };
    });
    const gh = createGitHub(withTree(getTree));
    await expect(gh.listFiles("o", "r", "h")).rejects.toMatchObject({ status: 500 });
    fail = false;
    expect(await gh.listFiles("o", "r", "h")).toHaveLength(2);
  });
});
