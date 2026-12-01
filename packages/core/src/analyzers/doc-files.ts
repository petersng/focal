const DOC_EXTENSIONS = /\.(md|markdown|rst|adoc)$/i;

/**
 * Whether a path is a documentation file, where prose mentions of code concepts are not code changes.
 * @param path Repo-relative file path.
 */
export function isDocFile(path: string): boolean {
  return DOC_EXTENSIONS.test(path);
}
