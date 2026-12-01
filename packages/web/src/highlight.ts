import Prism from "prismjs";
// Language components register on the global Prism, so they must load after it.
import "prismjs/components/prism-typescript.js";
import "prismjs/components/prism-jsx.js";
import "prismjs/components/prism-tsx.js";
import "prismjs/components/prism-json.js";
import "prismjs/components/prism-yaml.js";
import "prismjs/components/prism-toml.js";
import "prismjs/components/prism-bash.js";
import "prismjs/components/prism-python.js";
import "prismjs/components/prism-go.js";
import "prismjs/components/prism-rust.js";
import "prismjs/components/prism-sql.js";
import "prismjs/components/prism-solidity.js";
import "prismjs/components/prism-markdown.js";
import type { DiffRow } from "./diff.js";

/** A run of text and its token classes (`tok-keyword` etc.), empty for plain text. */
export interface Segment {
  text: string;
  className: string;
}

const LANGUAGES: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  sh: "bash",
  bash: "bash",
  py: "python",
  go: "go",
  rs: "rust",
  sql: "sql",
  sol: "solidity",
  md: "markdown",
  css: "css",
  html: "markup",
  xml: "markup",
  svg: "markup",
};

/** Above this many characters a hunk renders as plain text, keeping big diffs fast. */
export const MAX_HIGHLIGHT_CHARS = 200_000;

/** The Prism grammar for a file path, by extension, or null when the language is not supported. */
export function grammarFor(path: string): Prism.Grammar | null {
  const ext = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase();
  const name = ext ? LANGUAGES[ext] : undefined;
  return (name && Prism.languages[name]) || null;
}

/**
 * Highlights lines as one block, so constructs spanning lines (block comments, template strings) stay
 * correct, then splits the tokens back into one segment list per line.
 */
export function highlightLines(lines: string[], grammar: Prism.Grammar): Segment[][] {
  const out: Segment[][] = [[]];
  const walk = (node: string | Prism.Token | Prism.TokenStream, className: string): void => {
    if (typeof node === "string") {
      node.split("\n").forEach((text, i) => {
        if (i > 0) out.push([]);
        if (text) out.at(-1)!.push({ text, className });
      });
    } else if (Array.isArray(node)) {
      for (const n of node) walk(n, className);
    } else {
      const aliases = node.alias === undefined ? [] : [node.alias].flat();
      const own = [node.type, ...aliases].map((t) => `tok-${t}`).join(" ");
      walk(node.content, className ? `${className} ${own}` : own);
    }
  };
  walk(Prism.tokenize(lines.join("\n"), grammar), "");
  return out;
}

/**
 * Highlighted segments for each diff row, or null for gap rows and unsupported or oversized files.
 * The old side (context and deletions) and new side (context and additions) are tokenized separately
 * between gaps, so each reads as real code; context rows take the new side.
 */
export function highlightRows(rows: DiffRow[], path: string): (Segment[] | null)[] {
  const result: (Segment[] | null)[] = rows.map(() => null);
  const grammar = grammarFor(path);
  if (!grammar || rows.reduce((n, r) => n + r.text.length, 0) > MAX_HIGHLIGHT_CHARS) return result;
  let start = 0;
  for (let end = 0; end <= rows.length; end++) {
    const kind = rows[end]?.kind;
    if (kind !== undefined && kind !== "gap" && kind !== "more") continue;
    for (const side of ["add", "del"] as const) {
      const picked: number[] = [];
      for (let i = start; i < end; i++) if (rows[i]!.kind === "context" || rows[i]!.kind === side) picked.push(i);
      const lines = highlightLines(
        picked.map((i) => rows[i]!.text),
        grammar,
      );
      picked.forEach((i, k) => {
        if (rows[i]!.kind === side || side === "add") result[i] = lines[k] ?? [];
      });
    }
    start = end + 1;
  }
  return result;
}
