# Focal CLI: Design Spec

**Date:** 2026-10-14
**Status:** Draft, pending review
**Builds on:** `docs/superpowers/specs/2026-10-14-focal-design.md` (core)

## 1. Purpose

Point Focal at a real GitHub PR and see its tiered review, before the Action and server exist. Used to dogfood the classifier on real PRs. The GitHub fetch and auth code is written so the Action can reuse it.

## 2. Usage

```
focal check <pr> [--repo owner/repo] [--json] [--no-llm] [--verbose] [--policy <file>]

<pr> forms:
  123
  owner/repo#123
  https://github.com/owner/repo/pull/123
```

`--policy <file>` trials a local policy instead of the base branch's `.focal.yml` and prints `Using local policy <file> instead of the repo's .focal.yml` to stderr. An unreadable file exits 1, an invalid one exits 2.

`focal -h` / `focal --help` prints help to stdout and exits 0. Bare `focal` prints help to stderr and exits 1. The repo and PR are resolved before the token, so a repo error is reported before an auth error.

## 3. Repo resolution

First match wins:

1. Repo in the `<pr>` argument (`owner/repo#N` or PR URL), or `--repo`. Passing both with different repos is a usage error.
2. `FOCAL_REPO` env var (`owner/repo`).
3. `origin` remote of the git checkout in the current directory. SSH (`git@github.com:o/r.git`) and HTTPS (`https://github.com/o/r(.git)`) forms.
4. `defaultRepo` in `~/.config/focal/config.yml` (`$XDG_CONFIG_HOME/focal/config.yml` when set).

No match: exit 1 with an error naming all four sources. Repo must match `^[\w.-]+/[\w.-]+$`; PR number must be a positive integer.

Config file schema (strict, invalid file is an error):

```yaml
defaultRepo: acme/api
```

## 4. Auth

Token order: `GITHUB_TOKEN`, `GH_TOKEN`, then `gh auth token`. None available: exit 1 with "run `gh auth login` or set GITHUB_TOKEN". Tokens are never printed or logged.

## 5. Flow

1. Resolve repo and PR number.
2. Fetch PR metadata (title, head SHA, base SHA) and the PR diff (`application/vnd.github.diff`).
3. Load `.focal.yml` from the **base** SHA so a PR cannot weaken its own review. Missing file: defaults. Invalid: print the `PolicyError` message, exit 2.
4. `readFile(path)` reads head-SHA contents via the contents API. Files over 1 MB, directories, symlinks and submodules are treated as absent. Results are cached per run. Up to 8 concurrent requests.
5. LLM client: `createLlmClient(policy.llm, process.env)` unless `--no-llm`. When a client is used, print `Classifying with <provider>/<model>...` to stderr before `classify()` and `Classified N hunk(s)` after it (the hunk count is only known once the diff is split). When the policy wants the LLM but no client can be created, print `No credentials for <provider>; running rules only. Use --no-llm to silence.` instead.
6. `findFiles(glob)` lists the head tree for Prisma schema discovery. If listing fails, it returns no files and prints `Could not list repository files; skipping schema discovery.` to stderr once.
7. `classify()`, then print the report.

## 6. Output

Default: human report on stdout.

```
#412 Add CSV user export  (acme/api)   3 T1 · 2 T2 · 14 T3   [degraded: llm]
Summary: Adds admin CSV export of users incl. SSN.

TIER 1, needs your review
  src/users/export.ts:42-67  exportUsers()
    why: signal pii_access (tier 1) · analyzer:prisma pii_access: User.ssn
    agent: [concern] SSN written in plaintext
TIER 2, worth a glance
  ...
TIER 3, trivial: 14 hunks (--verbose to list)
```

- No T1 or T2 hunks: a green `Low tier only` line.
- Colour only when stdout is a TTY and `NO_COLOR` is unset or empty.
- `--json`: the `ClassificationResult` plus `{ repo, pr, title, url }`, pretty-printed.

## 7. Exit codes

| Code | Meaning |
|---|---|
| 0 | Classified, any tiers. Focal never blocks. |
| 1 | Usage, auth, network or GitHub error. |
| 2 | Invalid `.focal.yml` or config file. |

GitHub errors: 404 says "PR not found or no access to <repo>"; rate limit shows the reset time.

## 8. Package layout

```
packages/cli/
  package.json        @focal-review/cli, bin: focal
  src/
    index.ts          entry, argument parsing (node:util parseArgs), exit codes
    target.ts         repo + PR resolution
    config.ts         user config file
    auth.ts           token resolution
    github.ts         Octokit wrapper: PR meta, diff, file at ref
    report.ts         human and JSON output
  test/
```

`github.ts` and `auth.ts` take their dependencies as parameters (Octokit instance, exec function, env) so they can be tested without network and reused by the Action.

## 9. Testing

- `target.ts`: every source, precedence, URL and `#` forms, SSH and HTTPS origins, invalid input.
- `auth.ts`: env precedence, `gh` fallback, missing `gh`.
- `config.ts`: XDG path, missing file, invalid file.
- `github.ts`: fake Octokit with fixture responses; size and type filtering; base vs head refs.
- `report.ts`: snapshot of human output (colour off) and JSON shape.
- End to end `check` with fake GitHub layer.
- One manual smoke run against a public PR.

## 10. Out of scope

Repo aliases, watching repos, posting to GitHub, cross-run caching, GitHub Enterprise hosts.
