import { classify, DEFAULT_POLICY } from "@focal-review/core";
import { describe, expect, it, vi } from "vitest";
import { createGitHub, type OctokitLike } from "../src/source.js";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const httpError = (status: number) => Object.assign(new Error(`HttpError ${status}`), { status });

interface Listed {
  filename: string;
  status: string;
  previous_filename?: string;
  patch?: string;
}

/** A PR whose `.diff` GitHub refuses with 406. `contents` is keyed `<ref>:<path>`. */
function fakeOctokit(listed: Listed[], contents: Record<string, string>, opts: { changedFiles?: number } = {}) {
  const get = vi.fn(async (args: { mediaType?: { format: string } }) => {
    if (args.mediaType?.format === "diff") throw httpError(406);
    return {
      data: { changed_files: opts.changedFiles ?? listed.length, base: { sha: "base" }, head: { sha: "head" } },
    };
  });
  const listFiles = vi.fn(async ({ page, per_page }: { page: number; per_page: number }) => ({
    data: listed.slice((page - 1) * per_page, page * per_page),
  }));
  const compareCommitsWithBasehead = vi.fn(async () => ({ data: { merge_base_commit: { sha: "mb" } } }));
  const getContent = vi.fn(async ({ path, ref }: { path: string; ref: string }) => {
    const text = contents[`${ref}:${path}`];
    if (text === undefined) throw httpError(404);
    return { data: { type: "file", size: Buffer.byteLength(text), content: b64(text), encoding: "base64" } };
  });
  const octokit = {
    rest: { pulls: { get, listFiles }, repos: { compareCommitsWithBasehead, getContent } },
  } as unknown as OctokitLike;
  return { octokit, listFiles, compareCommitsWithBasehead };
}

const rulesOnly = (diff: string, contents: Record<string, string>) =>
  classify({
    diff,
    headSha: "head",
    prTitle: "T",
    policy: { ...DEFAULT_POLICY, llm: { ...DEFAULT_POLICY.llm, mode: "off" } },
    readFile: async (path) => contents[`head:${path}`] ?? null,
    llm: null,
  });

const numbered = (n: number, prefix = "line") => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);

describe("getDiff for diffs GitHub refuses", () => {
  it("rebuilds the diff from GitHub's per-file patches", async () => {
    const { octokit, compareCommitsWithBasehead } = fakeOctokit(
      [
        { filename: "a.ts", status: "modified", patch: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;" },
        { filename: "new.ts", status: "added", patch: "@@ -0,0 +1,1 @@\n+export const n = 1;" },
        { filename: "old.ts", status: "removed", patch: "@@ -1,1 +0,0 @@\n-export const o = 1;" },
        { filename: "b.ts", status: "renamed", previous_filename: "c.ts", patch: "@@ -1 +1 @@\n-x\n+y" },
      ],
      {},
    );
    const diff = await createGitHub(octokit).getDiff("o", "r", 1);
    expect(diff).toBe(
      [
        "diff --git a/a.ts b/a.ts",
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -1,1 +1,1 @@",
        "-const a = 1;",
        "+const a = 2;",
        "diff --git a/new.ts b/new.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/new.ts",
        "@@ -0,0 +1,1 @@",
        "+export const n = 1;",
        "diff --git a/old.ts b/old.ts",
        "deleted file mode 100644",
        "--- a/old.ts",
        "+++ /dev/null",
        "@@ -1,1 +0,0 @@",
        "-export const o = 1;",
        "diff --git a/c.ts b/b.ts",
        "rename from c.ts",
        "rename to b.ts",
        "--- a/c.ts",
        "+++ b/b.ts",
        "@@ -1 +1 @@",
        "-x",
        "+y",
        "",
      ].join("\n"),
    );
    expect(compareCommitsWithBasehead).not.toHaveBeenCalled();
  });

  it("diffs files listed without a patch against the merge base, so their changes are classified", async () => {
    const before = numbered(40);
    const after = [...before];
    after[19] = 'const awsKey = "AKIAIOSFODNN7EXAMPLE";';
    const contents = {
      "mb:big.ts": `${before.join("\n")}\n`,
      "base:big.ts": "a different file on the base branch tip\n",
      "head:big.ts": `${after.join("\n")}\n`,
      "head:added.ts": "export const x = 1;\n",
    };
    const { octokit, compareCommitsWithBasehead } = fakeOctokit(
      [
        { filename: "big.ts", status: "modified" },
        { filename: "added.ts", status: "added" },
      ],
      contents,
    );
    const diff = await createGitHub(octokit).getDiff("o", "r", 1);
    expect(compareCommitsWithBasehead).toHaveBeenCalledTimes(1);
    expect(diff).toContain("@@ -17,7 +17,7 @@\n line 17\n line 18\n line 19\n-line 20\n+const awsKey");
    expect(diff).toContain(
      "new file mode 100644\n--- /dev/null\n+++ b/added.ts\n@@ -0,0 +1,1 @@\n+export const x = 1;",
    );

    const result = await rulesOnly(diff, contents);
    const big = result.hunks.find((h) => h.file === "big.ts");
    expect(big?.tier).toBe(1);
    expect(big!.startLine).toBeLessThanOrEqual(20);
    expect(big!.endLine).toBeGreaterThanOrEqual(20);
    expect(result.hunks.some((h) => h.file === "added.ts")).toBe(true);
  });

  it("marks files with NUL bytes as binary", async () => {
    const { octokit } = fakeOctokit([{ filename: "logo.png", status: "added" }], { "head:logo.png": "\x89PNG\0\0" });
    expect(await createGitHub(octokit).getDiff("o", "r", 1)).toBe(
      "diff --git a/logo.png b/logo.png\nnew file mode 100644\nBinary files /dev/null and b/logo.png differ\n",
    );
  });

  it.each([
    ["a file without a patch cannot be read", [{ filename: "huge.ts", status: "modified" }], {}],
    ["GitHub lists fewer files than the PR changed", [], { changedFiles: 1 }],
    ["the PR changed more files than GitHub lists", [], { changedFiles: 3001 }],
  ])("rethrows GitHub's error when %s", async (_name, listed, opts) => {
    const { octokit } = fakeOctokit(listed, {}, opts);
    await expect(createGitHub(octokit).getDiff("o", "r", 1)).rejects.toMatchObject({ status: 406 });
  });

  it("does not fall back for other errors", async () => {
    const { octokit, listFiles } = fakeOctokit([], {});
    vi.mocked(octokit.rest.pulls.get).mockRejectedValueOnce(httpError(500));
    await expect(createGitHub(octokit).getDiff("o", "r", 1)).rejects.toMatchObject({ status: 500 });
    expect(listFiles).not.toHaveBeenCalled();
  });

  it("pages through the file list", async () => {
    const listed = Array.from({ length: 250 }, (_, i) => ({
      filename: `f${i}.ts`,
      status: "modified",
      patch: "@@ -1 +1 @@\n-a\n+b",
    }));
    const { octokit, listFiles } = fakeOctokit(listed, {});
    const diff = await createGitHub(octokit).getDiff("o", "r", 1);
    expect(listFiles).toHaveBeenCalledTimes(3);
    expect(diff.match(/^diff --git /gm)).toHaveLength(250);
  });

  it("shows a 1MB file it cannot diff in time as fully rewritten", async () => {
    const lines = 70_000;
    const contents = {
      "mb:big.txt": `${numbered(lines, "old").join("\n")}\n`,
      "head:big.txt": `${numbered(lines, "new").join("\n")}\n`,
    };
    expect(Buffer.byteLength(contents["head:big.txt"])).toBeLessThan(1_000_000);
    const { octokit } = fakeOctokit([{ filename: "big.txt", status: "modified" }], contents);
    const start = performance.now();
    const diff = await createGitHub(octokit).getDiff("o", "r", 1);
    expect(performance.now() - start).toBeLessThan(5000);
    expect(diff.match(/^-old /gm)).toHaveLength(lines);
    expect(diff.match(/^\+new /gm)).toHaveLength(lines);
  });
});
