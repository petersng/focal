import { isAbsolute, relative, resolve } from "node:path";

/** Throws unless `repo` looks like `owner/name`. */
export function assertRepo(repo: string): void {
  if (!/^\w[\w.-]*\/[\w.-]+$/.test(repo)) throw new Error(`invalid repo "${repo}", expected owner/name`);
}

/** Throws unless `pr` is a positive integer string. */
export function assertPrNumber(pr: string): void {
  if (!/^\d+$/.test(pr)) throw new Error(`invalid PR number "${pr}"`);
}

/** Throws unless `name` is a single safe path segment. */
export function assertCaseName(name: string): void {
  if (!/^[\w.-]+$/.test(name) || name === "." || name === "..") throw new Error(`invalid case name "${name}"`);
}

/** Resolves `path` under `base`. Returns null when it would escape `base`. */
export function safeTargetPath(base: string, path: string): string | null {
  const target = resolve(base, path);
  const rel = relative(base, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || isAbsolute(path)) return null;
  return target;
}
