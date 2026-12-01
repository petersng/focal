import { describe, expect, it } from "vitest";
import type { DiffRow } from "../src/diff.js";
import { grammarFor, highlightRows, MAX_HIGHLIGHT_CHARS } from "../src/highlight.js";

const row = (kind: DiffRow["kind"], text: string): DiffRow => ({ kind, oldLine: null, newLine: null, text });
const classesOf = (segments: { text: string; className: string }[] | null, text: string) =>
  segments?.find((s) => s.text === text)?.className;

describe("grammarFor", () => {
  it("picks a grammar by extension and returns null for unknown files", () => {
    expect(grammarFor("src/a.ts")).not.toBeNull();
    expect(grammarFor("src/App.TSX")).not.toBeNull();
    expect(grammarFor("contracts/Vault.sol")).not.toBeNull();
    expect(grammarFor("Makefile")).toBeNull();
    expect(grammarFor("notes.unknown")).toBeNull();
  });
});

describe("highlightRows", () => {
  it("tokenizes keywords and strings and keeps the text intact", () => {
    const rows = [row("add", 'const x = "hi";')];
    const [segments] = highlightRows(rows, "a.ts");
    expect(segments!.map((s) => s.text).join("")).toBe('const x = "hi";');
    expect(classesOf(segments!, "const")).toContain("tok-keyword");
    expect(classesOf(segments!, '"hi"')).toContain("tok-string");
  });

  it("carries block comments across lines", () => {
    const rows = [row("context", "/* start"), row("add", "still comment */"), row("add", "let y = 1;")];
    const out = highlightRows(rows, "a.ts");
    expect(classesOf(out[1]!, "still comment */")).toContain("tok-comment");
    expect(classesOf(out[2]!, "let")).toContain("tok-keyword");
  });

  it("tokenizes deletions with context only, not with additions", () => {
    // The added line opens a comment; the deleted line must not be swallowed by it.
    const rows = [row("add", "/* new"), row("del", "return 1;"), row("context", "*/")];
    const out = highlightRows(rows, "a.ts");
    expect(classesOf(out[1]!, "return")).toContain("tok-keyword");
  });

  it("restarts at gaps and leaves gap rows plain", () => {
    const rows = [row("add", "/* open"), row("gap", "..."), row("add", "return 1;")];
    const out = highlightRows(rows, "a.ts");
    expect(out[1]).toBeNull();
    expect(classesOf(out[2]!, "return")).toContain("tok-keyword");
  });

  it("skips unsupported and oversized files", () => {
    expect(highlightRows([row("add", "x")], "Makefile")).toEqual([null]);
    expect(highlightRows([row("add", "x".repeat(MAX_HIGHLIGHT_CHARS + 1))], "a.ts")).toEqual([null]);
  });

  it("gives empty lines an empty segment list", () => {
    expect(highlightRows([row("add", "")], "a.ts")).toEqual([[]]);
  });
});
