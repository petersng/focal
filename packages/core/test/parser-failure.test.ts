import { afterEach, describe, expect, it, vi } from "vitest";
import { Language, Node, Parser, Tree } from "web-tree-sitter";
import { parseUnifiedDiff } from "../src/diff/parse.js";
import { getParser } from "../src/lang/parser.js";
import { splitFile } from "../src/split/split.js";

const content = `export function f(a: number) {\n  return a + 1;\n}\n`;
const fileDiff = (path: string) =>
  parseUnifiedDiff(
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -2,1 +2,1 @@\n-  return a;\n+  return a + 1;\n`,
  )[0]!;
const fallback = [
  expect.objectContaining({ startLine: 1, endLine: 2, symbol: null, parser: "fallback", complexity: null }),
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getParser failures", () => {
  it("retries after the shared runtime init fails", async () => {
    vi.spyOn(Parser, "init").mockRejectedValueOnce(new Error("init failed"));
    await expect(getParser("python")).rejects.toThrow("init failed");
    await expect(getParser("python")).resolves.toBeInstanceOf(Parser);
  });

  it("retries after a grammar fails to load", async () => {
    vi.spyOn(Language, "load").mockRejectedValueOnce(new Error("wasm missing"));
    await expect(getParser("go")).rejects.toThrow("wasm missing");
    await expect(getParser("go")).resolves.toBeInstanceOf(Parser);
  });
});

describe("splitFile parser failures", () => {
  it("falls back to line hunks when the grammar fails to load", async () => {
    vi.spyOn(Language, "load").mockRejectedValueOnce(new Error("wasm missing"));
    expect(await splitFile(fileDiff("src/a.js"), content)).toEqual(fallback);
  });

  it("falls back to line hunks when parsing throws", async () => {
    vi.spyOn(Parser.prototype, "parse").mockImplementation(() => {
      throw new Error("parse failed");
    });
    expect(await splitFile(fileDiff("src/a.ts"), content)).toEqual(fallback);
  });

  it("falls back to line hunks when parsing returns null", async () => {
    vi.spyOn(Parser.prototype, "parse").mockReturnValue(null);
    expect(await splitFile(fileDiff("src/a.ts"), content)).toEqual(fallback);
  });

  it("falls back and frees the tree when measuring complexity throws", async () => {
    const del = vi.spyOn(Tree.prototype, "delete");
    vi.spyOn(Node.prototype, "namedChildren", "get").mockImplementation(() => {
      throw new Error("walk failed");
    });
    expect(await splitFile(fileDiff("src/a.ts"), content)).toEqual(fallback);
    expect(del).toHaveBeenCalledTimes(1);
  });
});
