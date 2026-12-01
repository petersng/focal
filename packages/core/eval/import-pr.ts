import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { classify, loadPolicy } from "../src/index.js";
import { assertCaseName, assertPrNumber, assertRepo, safeTargetPath } from "./import-helpers.js";

const MAX_FILE_BYTES = 1024 * 1024;

const here = dirname(fileURLToPath(import.meta.url));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { name: { type: "string" }, force: { type: "boolean" } },
});
const [repo, pr] = positionals;
if (!repo || !pr) throw new Error("usage: eval:import <owner/repo> <pr-number> [--name case] [--force]");
assertRepo(repo);
assertPrNumber(pr);
if (values.name !== undefined) assertCaseName(values.name);

const caseDir = join(here, "corpus", values.name ?? `${repo.replace("/", "-")}-${pr}`);
if (existsSync(caseDir) && !values.force) throw new Error(`${caseDir} already exists. Pass --force to overwrite.`);

const gh = (...args: string[]) =>
  execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const meta = JSON.parse(gh("pr", "view", pr, "--repo", repo, "--json", "title,headRefOid,files")) as {
  title: string;
  headRefOid: string;
  files: { path: string }[];
};
const diff = gh("pr", "diff", pr, "--repo", repo);

/** Fetches a file at the PR head. Returns null when missing, not a regular file, or over 1 MB. */
const fetchFile = (path: string): string | null => {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  try {
    const res = JSON.parse(gh("api", `repos/${repo}/contents/${encoded}?ref=${meta.headRefOid}`)) as {
      type?: string;
      size?: number;
      encoding?: string;
      content?: string;
    };
    if (res.type !== "file" || res.encoding !== "base64" || typeof res.content !== "string") return null;
    if ((res.size ?? 0) > MAX_FILE_BYTES) return null;
    return Buffer.from(res.content, "base64").toString("utf8");
  } catch {
    return null;
  }
};

const files = new Map<string, string>();
for (const path of new Set([...meta.files.map((f) => f.path), "prisma/schema.prisma"])) {
  const content = fetchFile(path);
  if (content !== null) files.set(path, content);
}
const policyText = fetchFile(".focal.yml");

const result = await classify({
  diff,
  headSha: meta.headRefOid,
  prTitle: meta.title,
  policy: loadPolicy(policyText),
  readFile: async (p) => files.get(p) ?? null,
  llm: null,
});
const hunks = result.hunks.map((h) =>
  h.symbol ? { file: h.file, symbol: h.symbol, tier: h.tier } : { file: h.file, line: h.startLine, tier: h.tier },
);
if (existsSync(caseDir)) await rm(caseDir, { recursive: true });
const filesDir = join(caseDir, "files");
for (const [path, content] of files) {
  const target = safeTargetPath(filesDir, path);
  if (!target) {
    console.warn(`Skipping unsafe path ${path}`);
    continue;
  }
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}
await mkdir(caseDir, { recursive: true });
await writeFile(join(caseDir, "diff.patch"), diff);
if (policyText) await writeFile(join(caseDir, "policy.yml"), policyText);
await writeFile(
  join(caseDir, "expected.json"),
  JSON.stringify({ title: meta.title, needs_review: true, hunks }, null, 2) + "\n",
);
console.log(`Wrote ${caseDir}. Review every tier in expected.json, then remove "needs_review".`);
