import { describe, expect, it } from "vitest";
import { mapHunkDiff, MAX_HUNK_ROWS, parseDiffText } from "../src/diff.js";

const diff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,10 +1,10 @@
 l1
 l2
 l3
 l4
-old5
+new5
 l6
 l7
 l8
 l9
 l10
@@ -40,3 +40,4 @@
 l40
+l41
 l42
 l43
\\ No newline at end of file
diff --git a/old.ts b/new.ts
similarity index 90%
rename from old.ts
rename to new.ts
--- a/old.ts
+++ b/new.ts
@@ -1,1 +1,1 @@
-a
+b
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
--- a/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-x
-y
diff --git a/img.png b/img.png
Binary files a/img.png and b/img.png differ
`;
const files = parseDiffText(diff);
const kinds = (rows: { kind: string }[]) => rows.map((r) => r.kind).join(",");

describe("mapHunkDiff", () => {
  it("returns the changed lines in range with 3 context lines each side", () => {
    const rows = mapHunkDiff(files, { file: "src/a.ts", startLine: 5, endLine: 5 });
    expect(kinds(rows)).toBe("context,context,context,del,add,context,context,context");
    expect(rows[0]).toEqual({ kind: "context", oldLine: 2, newLine: 2, text: "l2" });
    expect(rows[3]).toEqual({ kind: "del", oldLine: 5, newLine: null, text: "old5" });
    expect(rows[4]).toEqual({ kind: "add", oldLine: null, newLine: 5, text: "new5" });
  });

  it("marks a gap between diff chunks and skips no-newline markers", () => {
    const rows = mapHunkDiff(files, { file: "src/a.ts", startLine: 1, endLine: 45 });
    expect(rows.some((r) => r.kind === "gap")).toBe(true);
    expect(rows.some((r) => r.text.startsWith("\\"))).toBe(false);
  });

  it("maps renamed and deleted files, and gives binary files no rows", () => {
    expect(kinds(mapHunkDiff(files, { file: "new.ts", startLine: 1, endLine: 1 }))).toBe("del,add");
    expect(kinds(mapHunkDiff(files, { file: "gone.ts", startLine: 0, endLine: 0 }))).toBe("del,del");
    expect(mapHunkDiff(files, { file: "img.png", startLine: 1, endLine: 1 })).toEqual([]);
    expect(mapHunkDiff(files, { file: "missing.ts", startLine: 1, endLine: 1 })).toEqual([]);
  });

  it("caps a hunk at MAX_HUNK_ROWS with a trailing count row", () => {
    const n = MAX_HUNK_ROWS + 50;
    const big = `diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -0,0 +1,${n} @@\n${Array.from({ length: n }, (_, i) => `+x${i}`).join("\n")}\n`;
    const rows = mapHunkDiff(parseDiffText(big), { file: "b.ts", startLine: 1, endLine: n });
    expect(rows).toHaveLength(MAX_HUNK_ROWS + 1);
    expect(rows.at(-1)).toEqual({ kind: "more", oldLine: null, newLine: null, text: "... 50 more lines" });
  });

  it("limits a new file's rows to the hunk range plus context", () => {
    const add = `diff --git a/n.ts b/n.ts\n--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1,20 @@\n${Array.from({ length: 20 }, (_, i) => `+n${i + 1}`).join("\n")}\n`;
    const rows = mapHunkDiff(parseDiffText(add), { file: "n.ts", startLine: 11, endLine: 20 });
    expect(rows).toHaveLength(13);
    expect(rows[0]!.newLine).toBe(8);
  });

  it("keeps a replacement's deletions but not a neighbouring hunk's", () => {
    const rep = `diff --git a/r.ts b/r.ts\n--- a/r.ts\n+++ b/r.ts\n@@ -1,8 +1,6 @@\n r1\n r2\n-d3\n-d4\n-d5\n-d6\n+a3\n+a4\n+a5\n+a6\n r7\n r8\n`;
    const f = parseDiffText(rep);
    const b = mapHunkDiff(f, { file: "r.ts", startLine: 5, endLine: 6 });
    expect(b.filter((r) => r.kind === "del").map((r) => r.text)).not.toContain("d3");
    expect(b.filter((r) => r.kind === "del").length).toBeLessThan(4);
    const a = mapHunkDiff(f, { file: "r.ts", startLine: 3, endLine: 4 });
    expect(a.filter((r) => r.kind === "del")).toHaveLength(4);
  });
});
