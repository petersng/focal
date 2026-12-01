export type Language = "typescript" | "tsx" | "javascript" | "python" | "go";

const BY_EXTENSION: Record<string, Language> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  py: "python",
  go: "go",
};

/**
 * Maps a file path to a supported tree-sitter language.
 * @param path Repo-relative file path.
 * @returns The language, or null when the file has no supported grammar.
 */
export function detectLanguage(path: string): Language | null {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return BY_EXTENSION[ext] ?? null;
}
