import { describe, expect, it } from "vitest";
import { classify } from "../src/classify.js";
import { parseUnifiedDiff } from "../src/diff/parse.js";
import { loadPolicy } from "../src/policy/load.js";
import { fingerprint } from "../src/split/fingerprint.js";
import { splitFile } from "../src/split/split.js";

const content = `import x from "y";

export function keep(a: number) {
  return a;
}

export function changed(a: number) {
  if (a > 1) {
    return a * 2;
  }
  return a;
}
`;

const diff = `diff --git a/src/m.ts b/src/m.ts
--- a/src/m.ts
+++ b/src/m.ts
@@ -1,1 +1,1 @@
-import x from "z";
+import x from "y";
@@ -9,2 +9,2 @@ export function changed(a: number) {
-    return a;
+    return a * 2;
   }
`;

describe("splitFile", () => {
  it("groups changes by enclosing function and line-hunks the rest", async () => {
    const [file] = parseUnifiedDiff(diff);
    const hunks = await splitFile(file!, content);
    expect(hunks.map((h) => [h.startLine, h.endLine, h.symbol, h.parser])).toEqual([
      [1, 1, null, "fallback"],
      [7, 12, "changed", "tree-sitter"],
    ]);
    expect(hunks[1]!.complexity).toEqual({ cyclomatic: 2, nesting: 1, addedBranches: 0, removedBranches: 0 });
    expect(hunks[1]!.changedText).toBe("-    return a;\n    return a * 2;");
  });

  it("keeps deletion-only changes, anchored to the enclosing function", async () => {
    const delOnly = `diff --git a/src/m.ts b/src/m.ts
--- a/src/m.ts
+++ b/src/m.ts
@@ -8,4 +8,3 @@ export function changed(a: number) {
   if (a > 1) {
-    assertAdmin();
     return a * 2;
   }
`;
    const [file] = parseUnifiedDiff(delOnly);
    const hunks = await splitFile(file!, content);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]).toMatchObject({ symbol: "changed", changedText: "-    assertAdmin();" });
  });

  it("returns nothing for binary files and pure renames", async () => {
    const [bin] = parseUnifiedDiff(`diff --git a/a.png b/a.png\nBinary files a/a.png and b/a.png differ\n`);
    expect(await splitFile(bin!, null)).toEqual([]);
  });

  it("returns one file-level hunk for a deleted file", async () => {
    const [del] = parseUnifiedDiff(
      `diff --git a/o.ts b/o.ts\ndeleted file mode 100644\n--- a/o.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const x = 1;\n`,
    );
    expect(await splitFile(del!, null)).toEqual([
      expect.objectContaining({
        file: "o.ts",
        startLine: 0,
        endLine: 0,
        parser: "fallback",
        changedText: "-export const x = 1;",
      }),
    ]);
  });

  it("skips parsing minified files", async () => {
    const minified = "a".repeat(10_001);
    const [f] = parseUnifiedDiff(`diff --git a/v.js b/v.js\n--- a/v.js\n+++ b/v.js\n@@ -1 +1 @@\n-x\n+${minified}\n`);
    const hunks = await splitFile(f!, minified);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]!.parser).toBe("fallback");
  });
});

describe("splitFile changedText", () => {
  it("keeps diff order for multi-line deletions and does not treat added '-' lines as deletions", async () => {
    const d = `diff --git a/a.md b/a.md
--- a/a.md
+++ b/a.md
@@ -1,4 +1,3 @@
 head
-a
-b
-c
+x
+- item
`;
    const [file] = parseUnifiedDiff(d);
    const hunks = await splitFile(file!, null);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]!.changedText).toBe("-a\n-b\n-c\nx\n- item");
  });

  it("puts a deletion before an addition on the same line", async () => {
    const d = `diff --git a/a.md b/a.md
--- a/a.md
+++ b/a.md
@@ -1,2 +1,2 @@
-old
+new
 tail
`;
    const [file] = parseUnifiedDiff(d);
    // A deletion at the top of the file anchors to line 1, the same line as the addition.
    expect(Math.max(file!.deletions[0]!.anchorNewLine, 1)).toBe(file!.addedLines[0]);
    const hunks = await splitFile(file!, null);
    expect(hunks.map((h) => h.changedText)).toEqual(["-old\nnew"]);
  });

  it("uses diff text when content is unavailable", async () => {
    const [file] = parseUnifiedDiff(diff);
    const hunks = await splitFile(file!, null);
    expect(hunks.every((h) => h.parser === "fallback")).toBe(true);
    expect(hunks.map((h) => h.changedText).join("\n")).toContain("    return a * 2;");
  });
});

describe("fingerprint", () => {
  it("is stable for identical changes and differs when the change differs", () => {
    const a = fingerprint({ file: "a.ts", symbol: "f", changedText: "x" });
    expect(fingerprint({ file: "a.ts", symbol: "f", changedText: "x" })).toBe(a);
    expect(fingerprint({ file: "a.ts", symbol: "f", changedText: "y" })).not.toBe(a);
  });

  it("ignores whitespace-only differences", () => {
    expect(fingerprint({ file: "a.ts", symbol: "f", changedText: "x  =  1" })).toBe(
      fingerprint({ file: "a.ts", symbol: "f", changedText: "x = 1" }),
    );
  });
});

describe("splitFile addedBranches", () => {
  const branches = Array.from({ length: 19 }, (_, i) => `  if (a === ${i}) return "v${i}";`);
  const big = ["export function big(a: number) {", ...branches, '  return "end";', "}", ""].join("\n");
  const endLine = branches.length + 2;
  const hunkDiff = (removed: string, added: string) => `diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -${endLine},1 +${endLine},1 @@
-${removed}
+${added}
`;

  it("is 0 when editing a string literal in a complex function", async () => {
    const [file] = parseUnifiedDiff(hunkDiff('  return "old";', '  return "end";'));
    const [hunk] = await splitFile(file!, big);
    expect(hunk!.complexity).toEqual({ cyclomatic: 20, nesting: 1, addedBranches: 0, removedBranches: 0 });
  });

  it("counts an added if", async () => {
    const [file] = parseUnifiedDiff(hunkDiff('  return "end";', '  if (a < 0) return "neg";'));
    const added = big.replace('  return "end";', '  if (a < 0) return "neg";');
    const [hunk] = await splitFile(file!, added);
    expect(hunk!.complexity?.addedBranches).toBe(1);
  });

  it("counts a deleted guard as a removed branch", async () => {
    const guard = `diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,3 +1,2 @@
 export function big(a: number) {
-  if (!a && a !== 0) return "none";
   if (a === 0) return "v0";
`;
    const [file] = parseUnifiedDiff(guard);
    const [hunk] = await splitFile(file!, big);
    expect(hunk!.complexity).toEqual({ cyclomatic: 20, nesting: 1, addedBranches: 0, removedBranches: 2 });
  });
});

describe("splitFile nested hunks", () => {
  const nested = `describe("s", () => {
  const setup = 2;
  it("a", () => {
    const x = 1;
  });
  it("b", () => {
    if (setup) go();
  });
});
`;
  const nestedDiff = `diff --git a/src/n.test.ts b/src/n.test.ts
--- a/src/n.test.ts
+++ b/src/n.test.ts
@@ -2,4 +2,4 @@ describe("s", () => {
-  const setup = 1;
+  const setup = 2;
   it("a", () => {
-    const x = 0;
+    const x = 1;
   });
@@ -6,3 +6,3 @@ describe("s", () => {
   it("b", () => {
-    go();
+    if (setup) go();
   });
`;

  it("merges callbacks into the outermost hunk with changes in line order", async () => {
    const [file] = parseUnifiedDiff(nestedDiff);
    const hunks = await splitFile(file!, nested);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]).toMatchObject({ startLine: 1, endLine: 9, parser: "tree-sitter" });
    expect(hunks[0]!.changedText).toBe(
      [
        "-  const setup = 1;",
        "  const setup = 2;",
        "-    const x = 0;",
        "    const x = 1;",
        "-    go();",
        "    if (setup) go();",
      ].join("\n"),
    );
    expect(hunks[0]!.complexity?.addedBranches).toBe(1);
    expect(hunks[0]!.complexity?.removedBranches).toBe(0);
  });

  it("leaves sibling function hunks alone, with stable fingerprints", async () => {
    const siblings = `export function a() {
  return 2;
}

export function b() {
  return 4;
}
`;
    const sibDiff = `diff --git a/src/s.ts b/src/s.ts
--- a/src/s.ts
+++ b/src/s.ts
@@ -2,1 +2,1 @@
-  return 1;
+  return 2;
@@ -6,1 +6,1 @@
-  return 3;
+  return 4;
`;
    const [file] = parseUnifiedDiff(sibDiff);
    const hunks = await splitFile(file!, siblings);
    expect(hunks.map((h) => [h.startLine, h.endLine, h.symbol])).toEqual([
      [1, 3, "a"],
      [5, 7, "b"],
    ]);
    expect(fingerprint(hunks[0]!)).toBe(
      fingerprint({ file: "src/s.ts", symbol: "a", changedText: "-  return 1;\n  return 2;" }),
    );
  });
});

/** Builds a single-hunk unified diff by comparing before and after line by line. */
function lineDiff(path: string, before: string[], after: string[]): string {
  const body: string[] = [];
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    if (before[i] === after[i]) body.push(` ${before[i]}`);
    else {
      if (before[i] !== undefined) body.push(`-${before[i]}`);
      if (after[i] !== undefined) body.push(`+${after[i]}`);
    }
  }
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${before.length} +1,${after.length} @@\n${body.join("\n")}\n`;
}

async function classifyLines(path: string, before: string[], after: string[]) {
  const diff = lineDiff(path, before, after);
  const content = after.join("\n");
  return classify({
    diff,
    headSha: "x",
    prTitle: "t",
    policy: loadPolicy(null),
    readFile: async (p) => (p === path ? content : null),
    llm: null,
  });
}

describe("complexity of nested and merged functions", () => {
  it("flags a branch added inside an anonymous callback of a complex function as T1", async () => {
    const ifs = Array.from({ length: 20 }, (_, i) => `  if (a === ${i}) b++;`);
    const mk = (inner: string) => [
      "function handler(a: number, items: number[]) {",
      "  let b = 0;",
      ...ifs,
      "  items.forEach((x) => {",
      inner,
      "  });",
      "  return b;",
      "}",
    ];
    const r = await classifyLines("src/h.ts", mk("    b += x;"), mk("    if (x > 3) b += x;"));
    expect(r.hunks).toHaveLength(1);
    expect(r.hunks[0]!.complexity).toMatchObject({ cyclomatic: 21, addedBranches: 1 });
    expect(r.hunks[0]!.tier).toBe(1);
  });

  it("uses the most complex merged function and counts each added branch once", async () => {
    const ifs = Array.from({ length: 21 }, (_, i) => `    if (x === ${i}) y++;`);
    const mk = (outerLine: string, innerLine: string) => [
      "function outer(a: number) {",
      `  ${outerLine}`,
      "  const validate = (x: number) => {",
      "    let y = 0;",
      ...ifs,
      innerLine,
      "    return y;",
      "  };",
      "  return validate(a);",
      "}",
    ];
    const r = await classifyLines(
      "src/n.ts",
      mk("const z = 1;", "    y += 1;"),
      mk("const z = 2;", "    if (x > 99) y += 1;"),
    );
    expect(r.hunks).toHaveLength(1);
    expect(r.hunks[0]!.symbol).toBe("outer");
    expect(r.hunks[0]!.complexity).toEqual({ cyclomatic: 23, nesting: 1, addedBranches: 1, removedBranches: 0 });
    expect(r.hunks[0]!.tier).toBe(1);
  });

  it("counts a removed python elif as a removed branch", async () => {
    const ifs = Array.from({ length: 20 }, (_, i) => [`    if a == ${i}:`, "        b += 1"]).flat();
    const head = ["def check(a, user):", "    b = 0", ...ifs, "    if user.ok:", "        pass"];
    const r = await classifyLines(
      "app/v.py",
      [...head, "    elif user.owner_id != a:", "        raise Denied()", "    return b"],
      [...head, "    return b"],
    );
    expect(r.hunks).toHaveLength(1);
    expect(r.hunks[0]!.complexity?.removedBranches).toBeGreaterThanOrEqual(1);
    expect(r.hunks[0]!.tier).toBe(1);
  });

  it("counts removed ternaries and python boolean operators", async () => {
    const [file] = parseUnifiedDiff(
      lineDiff("src/t.ts", ["const f = (a, b) => a ? b : 0;"], ["const f = (a, b) => 0;"]),
    );
    const [hunk] = await splitFile(file!, "const f = (a, b) => 0;");
    expect(hunk!.complexity?.removedBranches).toBe(1);
    const [py] = parseUnifiedDiff(
      lineDiff("m.py", ["def f(a, b):", "    return a and b or a", ""], ["def f(a, b):", "    return a", ""]),
    );
    const [pyHunk] = await splitFile(py!, "def f(a, b):\n    return a\n");
    expect(pyHunk!.complexity?.removedBranches).toBe(2);
  });
});
