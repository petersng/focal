import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/diff/parse.js";
import { splitFile } from "../src/split/split.js";

/** Splits a one-file diff against its new content and returns each hunk's trivia. */
async function triviaOf(path: string, content: string, hunks: string) {
  const [file] = parseUnifiedDiff(`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${hunks}`);
  return (await splitFile(file!, content)).map((h) => h.trivia);
}

const ts = `import { a } from "./a";
import {
  b,
  c,
} from "./b";

/**
 * Charges the card.
 * Retries once.
 */
export function charge(amount: number, fee: number) {
  const total = amount
    * fee;
  const url = \`
  //cdn.example.com
  \`;
  return total; // done
}
`;

describe("splitFile trivia", () => {
  it("marks a JSDoc-only edit as comment", async () => {
    expect(await triviaOf("src/m.ts", ts, "@@ -8,1 +8,1 @@\n- * Bills the card.\n+ * Charges the card.\n")).toEqual([
      "comment",
    ]);
  });

  it("marks a deleted line inside a remaining JSDoc as comment", async () => {
    expect(await triviaOf("src/m.ts", ts, "@@ -8,2 +8,1 @@\n  * Charges the card.\n- * Old note.\n")).toEqual([
      "comment",
    ]);
  });

  it("marks an import-only edit as import, including a multi-line import body", async () => {
    expect(
      await triviaOf("src/m.ts", ts, '@@ -1,1 +1,1 @@\n-import { a } from "./z";\n+import { a } from "./a";\n'),
    ).toEqual(["import"]);
    expect(await triviaOf("src/m.ts", ts, "@@ -3,1 +3,1 @@\n-  x,\n+  b,\n")).toEqual(["import"]);
  });

  it("treats a deleted operator continuation line as code", async () => {
    expect(await triviaOf("src/m.ts", ts, "@@ -12,2 +12,1 @@\n   const total = amount\n-    * tax\n")).toEqual([
      undefined,
    ]);
  });

  it("treats a deleted // line inside a template string as code", async () => {
    expect(await triviaOf("src/m.ts", ts, "@@ -14,2 +14,1 @@\n   const url = `\n-  //old.example.com\n")).toEqual([
      undefined,
    ]);
  });

  it("treats code with a trailing comment as code", async () => {
    expect(
      await triviaOf("src/m.ts", ts, "@@ -17,1 +17,1 @@\n-  return amount; // done\n+  return total; // done\n"),
    ).toEqual([undefined]);
  });

  it("treats a dynamic import as code", async () => {
    const src = `export async function load() {\n  return import("./x");\n}\n`;
    expect(
      await triviaOf("src/d.ts", src, '@@ -2,1 +2,1 @@\n-  return import("./y");\n+  return import("./x");\n'),
    ).toEqual([undefined]);
  });

  it("marks comment and import changes together as import", async () => {
    expect(await triviaOf("src/m.ts", ts, '@@ -5,3 +5,3 @@\n-} from "./c";\n+} from "./b";\n \n-/*\n+/**\n')).toEqual([
      "import",
    ]);
  });

  it("handles Python and Go comments and imports", async () => {
    const py = `import os\n\n# helper\ndef f():\n    return os.sep\n`;
    expect(await triviaOf("a.py", py, "@@ -3,1 +3,1 @@\n-# old helper\n+# helper\n")).toEqual(["comment"]);
    expect(await triviaOf("a.py", py, "@@ -1,1 +1,1 @@\n-import sys\n+import os\n")).toEqual(["import"]);
    const go = `package m\n\nimport (\n\t"fmt"\n)\n\n// F prints.\nfunc F() { fmt.Println() }\n`;
    expect(await triviaOf("m.go", go, '@@ -4,1 +4,1 @@\n-\t"os"\n+\t"fmt"\n')).toEqual(["import"]);
    expect(await triviaOf("m.go", go, "@@ -7,1 +7,1 @@\n-// F logs.\n+// F prints.\n")).toEqual(["comment"]);
  });

  it("drops complexity for a comment-only hunk inside a function", async () => {
    const [file] = parseUnifiedDiff(
      "diff --git a/src/m.ts b/src/m.ts\n--- a/src/m.ts\n+++ b/src/m.ts\n@@ -12,2 +12,1 @@\n   const total = amount\n-  // is this right?\n",
    );
    const [h] = await splitFile(file!, ts);
    expect([h!.symbol, h!.trivia, h!.complexity]).toEqual(["charge", "comment", null]);
  });

  it("leaves fallback hunks unmarked", async () => {
    expect(await triviaOf("README.txt", "# hi\n", "@@ -1,1 +1,1 @@\n-# yo\n+# hi\n")).toEqual([undefined]);
  });

  it("classifies a 1MB file of comments quickly", async () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `// comment line ${i} with some padding text`);
    const content = `${lines.join("\n")}\n`;
    const hunks = lines.map((l, i) => `@@ -${i + 1},1 +${i + 1},1 @@\n-// old ${i}\n+${l}\n`).join("");
    const start = performance.now();
    const out = await triviaOf("big.ts", content, hunks);
    expect(performance.now() - start).toBeLessThan(5000);
    expect(new Set(out)).toEqual(new Set(["comment"]));
  });
});
