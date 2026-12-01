import { describe, expect, it } from "vitest";
import { isDocFile } from "../src/analyzers/doc-files.js";

describe("isDocFile", () => {
  it.each(["README.md", "x.markdown", "a/b.rst", "a.adoc"])("accepts %s", (p) => expect(isDocFile(p)).toBe(true));
  it.each(["src/a.ts", "md", "a.md.ts", "docs/readme", "requirements.txt", "CMakeLists.txt", "pages/a.mdx"])(
    "rejects %s",
    (p) => expect(isDocFile(p)).toBe(false),
  );
});
