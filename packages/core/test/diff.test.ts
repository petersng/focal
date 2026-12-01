import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/diff/parse.js";
import { detectLanguage } from "../src/lang/detect.js";
import { formatPatch } from "./fixtures.js";

const modified = `diff --git a/src/a.ts b/src/a.ts
index 1..2 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@
 function a() {
-  return 1;
+  return 2;
 }
+// tail
`;

const deleted = `diff --git a/old.ts b/old.ts
deleted file mode 100644
--- a/old.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-export const x = 1;
-export const y = 2;
`;

const binary = `diff --git a/logo.png b/logo.png
new file mode 100644
Binary files /dev/null and b/logo.png differ
`;

const rename = `diff --git a/a.ts b/b.ts
similarity index 100%
rename from a.ts
rename to b.ts
`;

describe("parseUnifiedDiff", () => {
  it("collects added lines and deletions anchored to new-file lines", () => {
    const [f] = parseUnifiedDiff(modified);
    expect(f).toMatchObject({ path: "src/a.ts", status: "modified", binary: false });
    expect(f!.addedLines).toEqual([2, 4]);
    expect(f!.deletions).toEqual([{ oldLine: 2, anchorNewLine: 1, text: "  return 1;" }]);
  });

  it("marks deleted files", () => {
    const [f] = parseUnifiedDiff(deleted);
    expect(f).toMatchObject({ path: "old.ts", status: "deleted" });
    expect(f!.deletions).toHaveLength(2);
  });

  it("marks binary files with no lines", () => {
    const [f] = parseUnifiedDiff(binary);
    expect(f).toMatchObject({ path: "logo.png", binary: true, addedLines: [], deletions: [] });
  });

  it("marks pure renames", () => {
    const [f] = parseUnifiedDiff(rename);
    expect(f).toMatchObject({ path: "b.ts", oldPath: "a.ts", status: "renamed", addedLines: [] });
  });
});

describe("detectLanguage", () => {
  it.each([
    ["src/a.ts", "typescript"],
    ["src/a.mts", "typescript"],
    ["src/a.tsx", "tsx"],
    ["src/a.jsx", "javascript"],
    ["src/a.cjs", "javascript"],
    ["app/x.py", "python"],
    ["cmd/main.go", "go"],
    ["README.md", null],
  ])("%s -> %s", (path, lang) => {
    expect(detectLanguage(path)).toBe(lang);
  });
});

describe("no-newline markers", () => {
  const noNewline = `diff --git a/n.ts b/n.ts
--- a/n.ts
+++ b/n.ts
@@ -1,2 +1,2 @@
 a
-b
\\ No newline at end of file
+c
\\ No newline at end of file
`;

  it("ignores '\\ No newline at end of file' markers", () => {
    const [f] = parseUnifiedDiff(noNewline);
    expect(f!.addedLines).toEqual([2]);
    expect(f!.deletions).toEqual([{ oldLine: 2, anchorNewLine: 1, text: "b" }]);
  });
});

describe("diffs with a preamble", () => {
  it("pairs each file with its own section after a git format-patch preamble", () => {
    const files = parseUnifiedDiff(formatPatch);
    expect(files.map((f) => [f.path, f.binary])).toEqual([
      ["logo.png", true],
      ["src/config.ts", false],
    ]);
    expect(files[1]!.addedLines).toEqual([1]);
    expect(files[1]!.patch).toMatch(/^diff --git a\/src\/config.ts/);
  });
});
