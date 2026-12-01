import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { EvalUsageError } from "./args.js";
import { safeTargetPath } from "./import-helpers.js";
import type { Label } from "./metrics.js";

export interface EvalCase {
  name: string;
  title: string;
  diff: string;
  policyText: string | null;
  labels: Label[];
  readFile: (path: string) => Promise<string | null>;
}

/**
 * Loads every case directory under `root`, optionally filtered by name.
 * @param root Corpus directory.
 * @param only Name of the single case to load.
 * @returns The cases, sorted by name.
 * @throws EvalUsageError when `only` matches no case directory.
 */
export async function loadCorpus(root: string, only?: string): Promise<EvalCase[]> {
  const names = (await readdir(root, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && (only === undefined || d.name === only))
    .map((d) => d.name)
    .sort();
  if (only !== undefined && names.length === 0) throw new EvalUsageError(`no case named "${only}" in ${root}`);
  return Promise.all(
    names.map(async (name) => {
      const dir = join(root, name);
      const expected = JSON.parse(await readFile(join(dir, "expected.json"), "utf8")) as {
        title: string;
        hunks: Label[];
        needs_review?: boolean;
      };
      if (expected.needs_review) {
        throw new Error(`${name}: labels not reviewed. Fix tiers in expected.json and remove "needs_review".`);
      }
      const policyPath = join(dir, "policy.yml");
      return {
        name,
        title: expected.title,
        diff: await readFile(join(dir, "diff.patch"), "utf8"),
        policyText: existsSync(policyPath) ? await readFile(policyPath, "utf8") : null,
        labels: expected.hunks,
        readFile: async (p: string) => {
          const full = safeTargetPath(join(dir, "files"), p);
          return full && existsSync(full) ? readFile(full, "utf8") : null;
        },
      };
    }),
  );
}
