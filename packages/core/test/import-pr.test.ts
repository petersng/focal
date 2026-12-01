import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assertCaseName, assertPrNumber, assertRepo, safeTargetPath } from "../eval/import-helpers.js";

const base = resolve("/tmp/case/files");

describe("safeTargetPath", () => {
  it("accepts nested paths", () => {
    expect(safeTargetPath(base, "src/a/b.ts")).toBe(resolve(base, "src/a/b.ts"));
  });
  it("rejects traversal and absolute paths", () => {
    expect(safeTargetPath(base, "../evil")).toBeNull();
    expect(safeTargetPath(base, "a/../../evil")).toBeNull();
    expect(safeTargetPath(base, "/etc/passwd")).toBeNull();
  });
});

describe("importer input validation", () => {
  it("accepts valid values", () => {
    expect(() => assertRepo("octocat/Hello-World")).not.toThrow();
    expect(() => assertPrNumber("12")).not.toThrow();
    expect(() => assertCaseName("my_case-1.v2")).not.toThrow();
  });
  it("rejects bad repo, pr and name", () => {
    for (const r of ["octocat", "a/b/c", "a/b;rm", "--x/y", "a/ b"]) expect(() => assertRepo(r)).toThrow();
    for (const p of ["", "1a", "-1", "../1"]) expect(() => assertPrNumber(p)).toThrow();
    for (const n of ["", ".", "..", "a/b", "../x", "a b"]) expect(() => assertCaseName(n)).toThrow();
  });
});
