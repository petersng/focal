# Focal

Review what matters.

Focal is a self-hosted, open source human code review layer on GitHub. It splits each PR into hunks, assigns each hunk a tier, and points humans at the code that needs a human: complex logic, PII access, auth, money, migrations, infra. Agents review the rest.

## Tiers

| Tier | Meaning                                                                          | UI default |
| ---- | -------------------------------------------------------------------------------- | ---------- |
| T1   | Human must review: PII, auth, money, migrations, infra, secrets, high complexity | Expanded   |
| T2   | Agent reviewed, worth a human glance: business logic, moderate complexity        | Collapsed  |
| T3   | Trivial: renames, types, tests, docs, generated code                             | Collapsed  |

- Rules set a floor tier. The LLM can raise a tier, never lower it.
- Every tier carries reasons tagged `rule`, `analyzer:<name>` or `llm`.
- Set `llm.mode: off` for fully deterministic classification.
- A tier's `paths` can hold `!` globs: a file that matches one is left out of that tier's path rules, so `["src/**", "!**/__tests__/**"]` lets tests fall through to tier 3. A glob starting with `!(` is an extglob, not an exclude.
- `llm.context.app` describes the application and `llm.context.critical` lists its critical areas (up to 30). Both go into the LLM's system prompt from the base-branch policy; a change that alters behaviour in a critical area is escalated to tier 1. See `.focal.example.yml`.

## Status

Early. This repo has `packages/core` (the classification library) with its eval harness, a CLI, GitHub helpers, and a review server with a web UI (see [Review server](#review-server)). The GitHub Action is not built yet.

## Review server

A hosted web app: log in with GitHub, browse open PRs on repos where the Focal GitHub App is installed, and open one to classify it on demand. Results are cached per head SHA, policy and Focal version. Feedback (thumbs up or down with the correct tier, reviewed marks) is shared and attributed.

The server stores classification results (file paths, symbols, reasons, LLM comments), feedback and encrypted GitHub tokens. It does not store diffs or file contents, though LLM comments and reasons can quote short snippets of the code.

### Create the GitHub App

1. GitHub settings, Developer settings, GitHub Apps, New GitHub App.
2. Callback URL: `https://<your-host>/auth/callback`. Check "Expire user authorization tokens". Uncheck "Active" under Webhook.
3. Repository permissions: Contents read-only, Pull requests read-only, Metadata read-only. No account permissions.
4. "Where can this GitHub App be installed?": Any account (or only this account).
5. Generate a client secret and a private key. Install the app on the org and pick repositories.

### Deploy on Render

1. New, Blueprint, point at this repo (`render.yaml`).
2. Set `FOCAL_BASE_URL` (`https://<your-host>`), `FOCAL_SECRET_KEY` (`openssl rand -base64 32`), `FOCAL_ALLOWED_ORGS` (required: comma-separated account logins whose installations may use Focal, or `*` to allow any account; the server refuses to start without it and logs the effective list), `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (the PEM, newlines or `\n`), `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `ANTHROPIC_API_KEY`.
3. Deploy. Migrations run on start; `/healthz` checks the database.

The blueprint wires `DATABASE_URL` to the `focal-db` database automatically.

The LLM provider and model come from each repo's `.focal.yml`, as in the CLI.

### Local development

```sh
docker run -d -p 5433:5432 -e POSTGRES_PASSWORD=focal postgres:16
export DATABASE_URL_TEST=postgres://postgres:focal@localhost:5433/postgres
pnpm build && pnpm test && pnpm e2e
```

`pnpm test` needs `DATABASE_URL_TEST` for the server package.

To run the server itself against a local Postgres:

```sh
export DATABASE_URL=postgres://postgres:focal@localhost:5433/postgres
export FOCAL_BASE_URL=http://localhost:10000
export FOCAL_SECRET_KEY=$(openssl rand -base64 32)
export FOCAL_ALLOWED_ORGS=<org>   # or * for any account
export GITHUB_APP_ID=... GITHUB_APP_PRIVATE_KEY=... GITHUB_CLIENT_ID=... GITHUB_CLIENT_SECRET=...
export ANTHROPIC_API_KEY=...
pnpm build && node packages/server/dist/index.js
```

Then open `FOCAL_BASE_URL`. The GitHub App callback URL must match it (`http://localhost:10000/auth/callback`).

To try it on your own repos without a GitHub App, run the dev server. It uses your GitHub token, skips login and only listens on localhost:

```sh
cp packages/server/dev/repos.example.txt packages/server/dev/repos.txt   # then list your repos, one owner/repo per line
pnpm build
GH_TOKEN=$(gh auth token) DATABASE_URL=postgres://postgres:focal@localhost:5433/postgres \
  ANTHROPIC_API_KEY=... pnpm --filter @focal-review/server dev:local
```

`dev/repos.txt` is git-ignored and read on every request, so edits apply on reload. Set `FOCAL_PORT` (default 10000) or `FOCAL_DEV_REPOS` (another repos file) to override.

## Quick start

Requires Node 22+ and pnpm.

```bash
pnpm install
pnpm typecheck
pnpm test
```

Copy `.focal.example.yml` to `.focal.yml` in your repo to configure tiers, PII fields and the LLM.
If `.focal.yml` omits tier 1 or tier 2, the default rules for that tier still apply; a tier you define replaces its default entirely (`tiers: { 1: { signals: [] } }` opts out).

How the rules apply:

- Complexity thresholds (`cyclomatic_gt`, `nesting_gt`) fire only when the change adds or removes a branch (`if`, `elif`, loops, `case`, `catch`, ternaries, `&&`, `||`, `??`, `and`, `or`) in the function. Editing a string in a large function does not. Branches in inline callbacks count toward the enclosing function.
- Prisma PII fields come from `pii.schema_path` (default `prisma/schema.prisma`). When that file is missing, Focal looks for `**/schema.prisma` in the PR head tree and reads up to 5 of them (the CLI supports this; other callers can pass `findFiles`).
- Doc files (`.md`, `.markdown`, `.rst`, `.adoc`) keep only `secrets` signals, so prose mentioning tokens or SQL is not T1. A real key in a README still is.

## CLI

Classify a real GitHub PR from the terminal.

```bash
pnpm install && pnpm build
node packages/cli/dist/index.js check owner/repo#123
```

`<pr>` can be `123`, `owner/repo#123` or `https://github.com/owner/repo/pull/123`.

Repo resolution, first match wins:

1. Repo in the `<pr>` argument, or `--repo` (both with different repos is an error).
2. `FOCAL_REPO` env var (`owner/repo`).
3. `origin` remote of the git checkout in the current directory.
4. `defaultRepo` in `~/.config/focal/config.yml` (`$XDG_CONFIG_HOME/focal/config.yml` when set).

Auth, first match wins: `GITHUB_TOKEN`, `GH_TOKEN`, then `gh auth token`.

| Flag                | Effect                                                       |
| ------------------- | ------------------------------------------------------------ |
| `--repo owner/repo` | Set the repo explicitly                                      |
| `--json`            | Print the classification as JSON                             |
| `--no-llm`          | Rules only, no LLM call                                      |
| `--verbose`         | List tier 3 hunks                                            |
| `--policy <file>`   | Trial a local policy file instead of the repo's `.focal.yml` |

If the repo tree cannot be listed, the check still runs without Prisma schema discovery and prints `Could not list repository files; skipping schema discovery.` to stderr.

Exit codes: `0` classified, `1` usage, auth, network or GitHub error, `2` invalid `.focal.yml` or config file.
`.focal.yml` is read from the PR base commit so a PR cannot weaken its own review.

`--policy <file>` never reads the repo's `.focal.yml`. It prints `Using local policy <file> instead of the repo's .focal.yml` to stderr so the override is obvious. An unreadable file exits `1`, an invalid one exits `2`.

Config file:

```yaml
defaultRepo: acme/api
```

## Eval

The eval harness classifies a labeled corpus of real PR diffs and reports accuracy. The headline metric is the missed-T1 rate. A label is checked against every hunk it matches: a T1 label is missed if any of them is below T1, and a T3 label counts as noise if any of them is T1.

```bash
pnpm eval                       # rules only, no keys needed (this is what CI runs)
pnpm eval --llm                 # rules plus LLM escalation
pnpm eval --max-missed-t1 0.05  # fail above this missed-T1 rate (plain decimal 0 to 1, else exit 2)
pnpm eval --case <name>         # run a single case
pnpm eval --corpus <dir>        # use another corpus (default eval/corpus)
pnpm eval --max-noise-increase 0.05  # fail if noise rate exceeds the baseline's by more than this (plain decimal 0 to 1, else exit 2; 1 turns the gate off)
pnpm eval --update-baseline     # rewrite the tier baseline (see below)
pnpm eval --require-baseline    # exit 1 if the baseline file is missing (CI uses this)
pnpm eval --results-dir <dir>   # write results files here (default eval/results)
```

`--corpus` and `--results-dir` take an absolute path, or a path relative to `packages/core`. Results files are named `<corpus dir>-<timestamp>.json`.

Each run is compared with a tier baseline that stores `{ file, symbol, startLine, tier }` per hunk fingerprint occurrence (`fingerprint#n`, the nth hunk of a case with that fingerprint), so one of two identical hunks disappearing is still detected. Older baselines keyed by bare fingerprint still load. It holds no source text, but does hold file paths and symbol names, so treat private corpus baselines as sensitive. A hunk that was T1 in the baseline and is now lower fails the run. Added, removed and other tier changes are listed but do not fail. On a full run, baseline cases that no longer exist are listed as `removed case`, and fail the run if they held T1 hunks. An empty corpus exits 1. Fingerprints hash the hunk text, so an edited or re-split hunk shows as removed plus added. A removed T1 hunk is paired with the added hunks in the same case and file (same symbol, or the nearest start line when it has no symbol); if that replacement is lower than T1 it fails as a `replaced` T1 drop, and if there is none it fails as `missing`. Without `--require-baseline` a missing baseline skips the drift and noise gates; with it the run exits 1. A baseline that is not valid JSON, does not match the baseline format, or was written for another corpus exits 2 with a message naming the file. The noise gate is skipped for `--case` runs. After an intended change, run `pnpm eval --update-baseline` and commit the result. The public corpus baseline is `eval/baselines/corpus.json`; other corpora use `baseline.json` inside their own directory. The baseline also stores the noise rate (labeled T3 hunks classified T1); a run fails if it exceeds the stored rate by more than `--max-noise-increase`. It also stores the number of labeled T3 hunks, and a full run fails if there are fewer now (labels were removed, which would hide noise); baselines without the count skip that check. The run also prints T1 precision. `--update-baseline` is rules-only: it cannot be combined with `--case` or `--llm`, and it refuses to write (exit 1) if any case result is degraded, the missed-T1 rate is above `--max-missed-t1`, or any label is unmatched. When a baseline already exists it prints the tier changes against it (T1 drops first) before overwriting it.

For private cases (for example PRs from proprietary repos), use `packages/core/eval/corpus-local/`. It is git-ignored, so those cases never reach this repo. Its `baseline.json`, and that of any `eval/corpus*` directory, is git-ignored too:

```bash
pnpm eval --corpus eval/corpus-local
```

Providers for `--llm`, selected by `llm.provider`:

| Provider    | Credentials                                                               |
| ----------- | ------------------------------------------------------------------------- |
| `anthropic` | `ANTHROPIC_API_KEY`                                                       |
| `bedrock`   | `AWS_REGION` and AWS credentials                                          |
| `openai`    | `OPENAI_API_KEY`                                                          |
| `ollama`    | `OLLAMA_BASE_URL` or `llm.base_url` (default `http://localhost:11434/v1`) |

### Adding a corpus case

1. Import a merged PR (needs the `gh` CLI, authenticated):
   ```bash
   pnpm --filter @focal-review/core eval:import <owner/repo> <pr> [--name <case>] [--force]
   ```
2. Open the new case's `expected.json` and fix the labels by hand.
3. Remove `"needs_review": true`. Eval refuses cases that still have it.

## Development

```bash
pnpm install
pnpm build
pnpm lint          # ESLint (type-checked rules, fails on warnings)
pnpm format        # Prettier, writes changes
pnpm format:check  # Prettier, check only
pnpm typecheck     # src, tests and eval (alias: pnpm type-check)
pnpm test
pnpm eval
```

CI installs with `pnpm install --frozen-lockfile --ignore-scripts`, then runs `pnpm build`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test` and `pnpm eval --require-baseline`, in that order (it does not run `pnpm format`). Actions are pinned to commit SHAs. A nightly workflow runs `pnpm test` with `FOCAL_FC_RUNS=2000` and a fresh `FOCAL_FC_SEED`, and prints the seed so a failure can be reproduced locally.

Property tests run 200 cases with seed 42 by default; override with `FOCAL_FC_RUNS` (a positive integer) and `FOCAL_FC_SEED` (a non-negative integer). `fast-check` is a root dev dependency only, shared by both packages and the setup in `test/fast-check-setup.ts`.

The `leak-guard` workflow checks each pull request and push to `main`: every author and committer email must be a GitHub noreply address, no tracked file or commit message may contain a term from the `LEAK_DENYLIST` repo secret (one term per line), and gitleaks must find no secrets. Set your noreply email before committing: `git config user.email <id>+<login>@users.noreply.github.com`.

`pnpm type-check` is an alias of `pnpm typecheck`, kept for tooling that expects that name.

The root `typescript` dependency is TS 6 (`@typescript/typescript6`), there only because typescript-eslint does not support TS 7 yet. Do not run `tsc` at the repo root; use `pnpm typecheck`, which runs each package's own TS 7. Remove the root alias once typescript-eslint supports TS 7.

## Design

See [the design spec](docs/superpowers/specs/2026-10-14-focal-design.md).
