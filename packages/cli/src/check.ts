import { classify, createLlmClient, PolicyError } from "@focal-review/core";
import { preparePr, redact, type GitHubSource } from "@focal-review/github";
import { CliError } from "./errors.js";
import { toCliError } from "./github.js";
import { clean, formatJson, formatReport, sanitizeMultiline } from "./report.js";
import { resolveTarget } from "./target.js";

export interface CheckDeps {
  env: Record<string, string | undefined>;
  /** Resolves credentials and returns the GitHub client. Called only after the target is resolved. */
  connect: () => Promise<GitHubSource>;
  /** URL of the current checkout's `origin` remote, or null. */
  gitOrigin: () => Promise<string | null>;
  /** `defaultRepo` from the user config, or null. */
  configRepo: () => Promise<string | null>;
  /** Receives progress lines (no trailing newline). */
  stderr: (line: string) => void;
  /** Overrides the LLM client factory. Defaults to core's `createLlmClient`. */
  createLlm?: typeof createLlmClient;
  /** Overrides the classifier. Defaults to core's `classify`. */
  classifyImpl?: typeof classify;
  /** Reads a local file as UTF-8. Required when `CheckOptions.policyFile` is set. */
  readLocalFile?: (path: string) => Promise<string>;
}

export interface CheckOptions {
  prArg: string;
  repoFlag?: string;
  json: boolean;
  noLlm: boolean;
  verbose: boolean;
  color: boolean;
  /** Local policy file used instead of the base branch's `.focal.yml`. */
  policyFile?: string;
}

/**
 * Fetches a PR, classifies it and renders the report.
 * The target is resolved before `deps.connect` so repo errors come before auth errors.
 * The policy is read from the base SHA so a PR cannot weaken its own review,
 * unless `opts.policyFile` points at a local policy to trial instead.
 * @returns The text for stdout, without a trailing newline.
 * @throws CliError: exit 1 for usage, auth or GitHub errors, exit 2 for an invalid `.focal.yml`.
 */
export async function runCheck(opts: CheckOptions, deps: CheckDeps): Promise<string> {
  const target = await resolveTarget({
    prArg: opts.prArg,
    ...(opts.repoFlag === undefined ? {} : { repoFlag: opts.repoFlag }),
    env: deps.env,
    gitOrigin: deps.gitOrigin,
    configRepo: deps.configRepo,
  });
  const { owner, repo, pr: number } = target;
  const context = `${owner}/${repo}#${number}`;
  const github = await deps.connect();
  const { policyFile } = opts;

  const prepared = await preparePr(github, owner, repo, number, {
    ...(policyFile === undefined ? {} : { readPolicy: () => loadPolicyText(policyFile, deps) }),
    onDiscoveryError: () => deps.stderr("Could not list repository files; skipping schema discovery."),
  }).catch((err: unknown) => {
    if (err instanceof CliError) throw err;
    throw err instanceof PolicyError ? new CliError(err.message, 2, { cause: err }) : toCliError(err, context);
  });
  const { pr, diff, policy } = prepared;
  const effective = opts.noLlm ? { ...policy, llm: { ...policy.llm, mode: "off" as const } } : policy;

  const llm = opts.noLlm ? null : (deps.createLlm ?? createLlmClient)(effective.llm, deps.env);
  if (llm) deps.stderr(`Classifying with ${clean(effective.llm.provider)}/${clean(effective.llm.model)}...`);
  else if (effective.llm.mode !== "off") {
    deps.stderr(`No credentials for ${clean(effective.llm.provider)}; running rules only. Use --no-llm to silence.`);
  }

  // Only GitHub read failures are mapped; classifier bugs propagate with their own message.
  const mapGitHubError = (err: unknown): never => {
    throw err instanceof CliError ? err : toCliError(err, context);
  };
  const result = await (deps.classifyImpl ?? classify)({
    diff,
    headSha: pr.headSha,
    prTitle: pr.title,
    policy: effective,
    readFile: (path) => prepared.readFile(path).catch(mapGitHubError),
    findFiles: (glob) => prepared.findFiles(glob),
    llm,
  });
  if (llm) deps.stderr(`Classified ${result.hunks.length} ${result.hunks.length === 1 ? "hunk" : "hunks"}`);

  const input = { target, pr, result };
  return opts.json ? formatJson(input) : formatReport(input, { color: opts.color, verbose: opts.verbose });
}

/** Reads the local `--policy` file. */
async function loadPolicyText(file: string, deps: CheckDeps): Promise<string> {
  if (!deps.readLocalFile) throw new Error("readLocalFile is required with policyFile");
  deps.stderr(`Using local policy ${clean(file)} instead of the repo's .focal.yml`);
  return deps.readLocalFile(file).catch((cause: unknown) => {
    throw new CliError(`Cannot read policy file ${clean(file)}`, 1, { cause });
  });
}

/**
 * Converts any thrown value into the stderr message and exit code, with secrets redacted and
 * escape sequences stripped (messages can echo repo content such as `.focal.yml` keys).
 * CliErrors keep their message and code; anything else becomes a one-line `focal: ...` message with exit 1.
 */
export function formatFatal(err: unknown, secrets: string[]): { message: string; exitCode: 1 | 2 } {
  if (err instanceof CliError)
    return { message: redact(sanitizeMultiline(err.message), secrets), exitCode: err.exitCode };
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split("\n")[0]!.trim();
  return { message: redact(sanitizeMultiline(`focal: ${firstLine}`), secrets), exitCode: 1 };
}
