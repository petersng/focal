import { describe, expect, it } from "vitest";
import { classify } from "../src/classify.js";
import { parseUnifiedDiff } from "../src/diff/parse.js";
import { getParser } from "../src/lang/parser.js";
import { FUNCTION_NODES, symbolName } from "../src/lang/nodes.js";
import { measureComplexity } from "../src/split/complexity.js";
import type { Language } from "../src/lang/detect.js";
import { loadPolicy } from "../src/policy/load.js";
import { splitFile } from "../src/split/split.js";

async function firstFn(lang: Language, src: string) {
  const parser = await getParser(lang);
  const tree = parser.parse(src)!;
  return tree.rootNode.descendantsOfType(FUNCTION_NODES[lang])[0]!;
}

describe("measureComplexity", () => {
  it("counts TS branches and nesting", async () => {
    const fn = await firstFn(
      "typescript",
      `function f(a: number, b: boolean) {
        if (a > 1) { for (const x of [1]) { if (b && x) return 1; } }
        return a ? 2 : 3;
      }`,
    );
    expect(symbolName(fn)).toBe("f");
    // 1 base + if + for + if + && + ternary = 6
    expect(measureComplexity(fn, "typescript")).toEqual({
      cyclomatic: 6,
      nesting: 3,
      addedBranches: 0,
      removedBranches: 0,
    });
  });

  it("names arrow functions assigned to a const", async () => {
    const fn = await firstFn("typescript", `export const handler = async (x: number) => x + 1;`);
    expect(symbolName(fn)).toBe("handler");
  });

  it("handles python", async () => {
    const fn = await firstFn("python", `def g(x):\n    if x and x > 1:\n        return 1\n    return 0\n`);
    expect(symbolName(fn)).toBe("g");
    expect(measureComplexity(fn, "python")).toEqual({
      cyclomatic: 3,
      nesting: 1,
      addedBranches: 0,
      removedBranches: 0,
    });
  });

  it("handles go", async () => {
    const fn = await firstFn("go", `package m\nfunc H(x int) int {\n if x > 0 { return 1 }\n return 0\n}\n`);
    expect(symbolName(fn)).toBe("H");
    expect(measureComplexity(fn, "go")).toEqual({ cyclomatic: 2, nesting: 1, addedBranches: 0, removedBranches: 0 });
  });

  it("does not count go else-if chains as nesting", async () => {
    const fn = await firstFn(
      "go",
      `package m\nfunc H(x int) int {\n if x > 0 { return 1 } else if x < 0 { return 2 } else if x == 0 { return 3 }\n return 0\n}\n`,
    );
    expect(measureComplexity(fn, "go")).toEqual({ cyclomatic: 4, nesting: 1, addedBranches: 0, removedBranches: 0 });
  });

  it("does not count ts else-if chains as nesting", async () => {
    const fn = await firstFn(
      "typescript",
      `function f(x: number) { if (x > 0) { return 1; } else if (x < 0) { return 2; } else if (x === 0) { return 3; } return 0; }`,
    );
    expect(measureComplexity(fn, "typescript")).toEqual({
      cyclomatic: 4,
      nesting: 1,
      addedBranches: 0,
      removedBranches: 0,
    });
  });
});

describe("addedBranches", () => {
  const src = `function f(a: number, b: boolean) {
  if (a > 1) return 1;
  if (a > 2) return 2;
  if (a > 3) return 3;
  return a > 4 && b;
}`;

  it("counts only decision points starting on added lines", async () => {
    const fn = await firstFn("typescript", src);
    expect(measureComplexity(fn, "typescript", new Set([3])).addedBranches).toBe(1);
  });

  it("counts counted boolean operators on added lines", async () => {
    const fn = await firstFn("typescript", src);
    expect(measureComplexity(fn, "typescript", new Set([5])).addedBranches).toBe(1);
  });

  it("is 0 without addedLines or when added lines hold no branches", async () => {
    const fn = await firstFn("typescript", src);
    expect(measureComplexity(fn, "typescript").addedBranches).toBe(0);
    expect(measureComplexity(fn, "typescript", new Set([1])).addedBranches).toBe(0);
  });
});

describe("addedBranches on continuation lines", () => {
  it("counts a boolean operator on its own added line", async () => {
    const fn = await firstFn(
      "typescript",
      "function f(a: boolean, b: boolean, c: boolean) {\n  if (a\n    && b\n    && c) return 1;\n}",
    );
    expect(measureComplexity(fn, "typescript", new Set([4])).addedBranches).toBe(1);
  });

  it("counts a ternary when only an arm line is added", async () => {
    const fn = await firstFn("typescript", "function f(a: boolean) {\n  return a\n    ? 1\n    : 2;\n}");
    expect(measureComplexity(fn, "typescript", new Set([3])).addedBranches).toBe(1);
  });
});

describe("deeply nested expressions", () => {
  // 20,000-term concatenation, one term per line so the file stays under the minified-line cutoff.
  const deep = `function f() {\n  return "b"\n${'  + "a"\n'.repeat(19_999)};\n}\n`;
  const diff = `diff --git a/src/deep.ts b/src/deep.ts
--- a/src/deep.ts
+++ b/src/deep.ts
@@ -2,1 +2,1 @@
-  return "a"
+  return "b"
`;

  it("measures a 20,000-term expression without overflowing the stack", async () => {
    const fn = await firstFn("typescript", deep);
    expect(measureComplexity(fn, "typescript")).toEqual({
      cyclomatic: 1,
      nesting: 0,
      addedBranches: 0,
      removedBranches: 0,
    });
  });

  it("counts every operator of a deep boolean chain", async () => {
    const fn = await firstFn("typescript", `function f(a: boolean) {\n  return a\n${"  && a\n".repeat(4_999)};\n}\n`);
    expect(measureComplexity(fn, "typescript")).toEqual({
      cyclomatic: 5_000,
      nesting: 0,
      addedBranches: 0,
      removedBranches: 0,
    });
  });

  it("splits and classifies a file with a deep expression", async () => {
    const [file] = parseUnifiedDiff(diff);
    const hunks = await splitFile(file!, deep);
    expect(hunks.map((h) => [h.symbol, h.parser])).toEqual([["f", "tree-sitter"]]);
    const r = await classify({
      diff,
      headSha: "x",
      prTitle: "t",
      policy: loadPolicy(null),
      readFile: async (p) => (p === "src/deep.ts" ? deep : null),
      llm: null,
    });
    expect(r.hunks).toHaveLength(1);
  });
});

describe("addedBranches inside callbacks", () => {
  const ifs = Array.from({ length: 20 }, (_, i) => `  if (a === ${i}) b++;`);
  const src = [
    "function handler(a: number, items: number[]) {",
    "  let b = 0;",
    ...ifs,
    "  items.forEach((x) => {",
    "    if (x > 3) b += x;",
    "  });",
    "  return b;",
    "}",
  ].join("\n");

  it("counts a branch added in an anonymous callback without changing cyclomatic or nesting", async () => {
    const fn = await firstFn("typescript", src);
    expect(measureComplexity(fn, "typescript", new Set([24]))).toEqual({
      cyclomatic: 21,
      nesting: 1,
      addedBranches: 1,
      removedBranches: 0,
    });
  });
});
