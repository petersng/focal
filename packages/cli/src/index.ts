#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { createGitHub } from "@focal-review/github";
import { Octokit } from "@octokit/rest";
import { resolveToken, type Exec } from "./auth.js";
import { formatFatal, runCheck } from "./check.js";
import { configPath, loadUserConfig } from "./config.js";
import { usage } from "./errors.js";
import { useColor } from "./report.js";

const HELP = `Usage: focal check <pr> [--repo owner/repo] [--json] [--no-llm] [--verbose] [--policy <file>]

<pr> forms:
  123
  owner/repo#123
  https://github.com/owner/repo/pull/123

Options:
  --repo owner/repo   Repository (default: FOCAL_REPO, git origin, then config defaultRepo)
  --json              Print the classification as JSON
  --no-llm            Skip the LLM and classify with rules only
  --verbose           List tier 3 hunks
  --policy <file>     Use a local policy file instead of the repo's .focal.yml
  -h, --help          Show this help

Exit codes: 0 classified, 1 usage/auth/GitHub error, 2 invalid .focal.yml or config file.`;

// Octokit logs every 404 to stderr; missing files are expected here.
const noop = () => {};
const SILENT_LOG = { debug: noop, info: noop, warn: noop, error: noop };

const exec: Exec = (cmd, args) =>
  new Promise((resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- ExecFileException is an Error; @types/node does not say so.
    execFile(cmd, args, { cwd: process.cwd() }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

const gitOrigin = () =>
  exec("git", ["remote", "get-url", "origin"]).then(
    (out) => out.trim() || null,
    () => null,
  );

async function main(argv: string[]): Promise<void> {
  const secrets: string[] = [];
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        repo: { type: "string" },
        json: { type: "boolean", default: false },
        "no-llm": { type: "boolean", default: false },
        verbose: { type: "boolean", default: false },
        policy: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    const [command, prArg, ...extra] = positionals;
    if (values.help) {
      process.stdout.write(`${HELP}\n`);
      return;
    }
    if (command === undefined) throw usage(HELP);
    if (command !== "check") throw usage(`Unknown command "${command}".\n\n${HELP}`);
    if (prArg === undefined || extra.length > 0) throw usage(`Expected exactly one <pr> argument.\n\n${HELP}`);

    const out = await runCheck(
      {
        prArg,
        ...(values.repo === undefined ? {} : { repoFlag: values.repo }),
        ...(values.policy === undefined ? {} : { policyFile: values.policy }),
        json: values.json,
        noLlm: values["no-llm"],
        verbose: values.verbose,
        color: useColor(process.stdout, process.env),
      },
      {
        env: process.env,
        connect: async () => {
          const token = await resolveToken(process.env, exec);
          secrets.push(token);
          return createGitHub(new Octokit({ auth: token, userAgent: "focal-cli", log: SILENT_LOG }));
        },
        gitOrigin,
        configRepo: async () => (await loadUserConfig(configPath(process.env, homedir()))).defaultRepo ?? null,
        readLocalFile: (path) => readFile(path, "utf8"),
        stderr: (line) => process.stderr.write(`${line}\n`),
      },
    );
    process.stdout.write(`${out}\n`);
  } catch (err) {
    const { message, exitCode } = formatFatal(err, secrets);
    process.stderr.write(`${message}\n`);
    process.exitCode = exitCode;
  }
}

void main(process.argv.slice(2));
