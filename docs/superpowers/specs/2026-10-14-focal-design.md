# Focal: Design Spec

**Date:** 2026-10-14
**Status:** Draft, pending review
**Tagline:** Review what matters.

## 1. Purpose

AI agents now write and review a large share of code. Human review time is the scarce resource, but most PRs mix a few lines that matter with a lot of boilerplate.

Focal is a self-hosted, open source review layer on top of GitHub. It splits each PR into hunks, assigns each hunk a tier, and points humans at the code that needs a human: complex logic, PII access, auth, money, migrations, infra. Agents review the rest.

### Goals

- Humans spend most of their review time on Tier 1 code.
- Tier 1 code is rarely misclassified as lower tier (low missed-T1 rate).
- Every tier decision is explainable and traceable to a rule, signal or LLM reason.
- Teams can measure classifier accuracy and tune it through reviewed policy changes.
- Setup takes minutes: one Docker container plus a GitHub Action.

### Non-goals (v1)

- Agent approval or merge authority. Humans approve and merge.
- Blocking merges. Focal never gates a PR; merging directly in GitHub always works.
- SaaS, multi-tenancy, billing.
- GitLab and Bitbucket (the provider interface stays clean for later).

### Audience

Designed for self-hosting by any team.

## 2. Tiers

| Tier | Meaning | UI default |
|---|---|---|
| T1 | Human must review: PII, auth, money, migrations, infra, secrets, high complexity | Expanded |
| T2 | Agent reviewed, worth a human glance: business logic, moderate complexity | Collapsed |
| T3 | Trivial: renames, types, tests, docs, generated code | Collapsed |

A PR with no T1 or T2 hunks shows a green "low tier only" state. All items stay expandable for optional review.

## 3. Architecture

TypeScript monorepo:

```
packages/
  core/        diff -> hunks -> tiers -> agent review. Pure library, no GitHub or DB I/O.
    splitter/    tree-sitter hunking (function/block level), line-hunk fallback
    rules/       deterministic policy engine (reads .focal.yml)
    analyzers/   plugin interface for deep signals: prisma, ts-auth, ...
    classifier/  rules first, LLM escalates, resolve final tier + reasons
    reviewer/    agent review comments per hunk
    llm/         provider adapter: Anthropic, OpenAI, Bedrock, Ollama
  action/      GitHub Action: runs core on a PR, POSTs result to server,
               writes a summary check run (conclusion always "neutral")
  server/      API, SQLite/Postgres, GitHub App auth, feedback, suggestions
  web/         review UI: inbox, tier-sorted PR view, feedback, approve/merge
```

### Boundaries

- `core` takes a diff plus repo context and returns a `ClassificationResult`. It knows nothing about GitHub or the database. This keeps it testable alone and reusable (for example a future `focal check` CLI).
- `action` and `server` communicate through one versioned JSON schema: `ClassificationResult v1`.
- `server` never runs classification. It stores and serves results. If the server is down, PRs still get a check run summary.
- GitHub is the source of truth for PR state, approvals and merges. The Focal database holds only Focal data: classifications, feedback, review marks, usage events and suggestions.

### Language and tooling

- TypeScript everywhere. One toolchain, and `ClassificationResult` types are shared by `core`, `server` and `web`.
- JS Action (not Docker) for fast startup. Bundled with esbuild into a single `dist/index.js`.
- tree-sitter via `web-tree-sitter` (WASM) with prebuilt grammar `.wasm` files. No native builds, runs anywhere including inside the Action bundle.

### Data flow

```
PR opened/synchronized
  -> GitHub Action runs core
  -> check run summary posted (neutral)
  -> ClassificationResult POSTed to server (OIDC auth)
  -> web UI reads server + live GitHub diff as the logged-in user
  -> human reviews T1, gives feedback, approves/comments/merges via GitHub API
```

## 4. Classification pipeline

```
diff -> splitter -> hunks[] -> for each hunk:
  1. rules      -> floor tier + reasons (deterministic)
  2. analyzers  -> signals (pii_access, auth_change, complexity, ...)
  3. LLM        -> proposed tier + reason (hunk + signals + surrounding context)
  4. resolve    -> final tier = max(rule floor, LLM proposal)
-> agent review on all hunks -> ClassificationResult
```

### Invariants

- **The LLM can raise a tier but never lower it.** Missing a T1 is the dangerous direction, so it stays deterministic.
- **Signals beat paths.** A T3 path (e.g. a test file) that touches a PII field is still T1.
- **Every tier carries reasons**, each tagged with its source (`rule`, `analyzer:<name>`, `llm`).

### Hunk splitting

- tree-sitter parses changed files and splits diffs at function/block boundaries.
- v1 grammars: TypeScript/JavaScript, Python, Go.
- Unsupported or unparseable files fall back to plain diff hunks, marked `parser: fallback`.
- Complexity (cyclomatic, nesting depth) is computed per function from the syntax tree. Nested hunks merge into the outermost function, which takes the highest cyclomatic and nesting of the functions it covers.
- Complexity thresholds apply only when the change adds or removes a branch. Added branches are counted from the syntax tree, including inside inline callbacks; removed branches are counted from deleted lines (`if`, `elif`, loops, `case`, `catch`, ternaries, `&&`, `||`, `??`, `and`, `or`), over-counting rather than missing one.

### Analyzers (v1)

- `prisma`: reads `pii.schema_path` (default `prisma/schema.prisma`), finds fields annotated `/// @pii`, flags hunks that read or write them. When that file is missing and the caller passes `findFiles`, it reads up to 5 `**/schema.prisma` files instead.
- `generic`: secrets, raw SQL, crypto and PII in logs, on changed lines.
- Doc files (`.md`, `.markdown`, `.rst`, `.adoc`) keep only `secrets` signals; other analyzer signals and their reasons are dropped in `classify`.
- `ts-auth`: flags changes to auth middleware, session/token handling, permission checks.

Analyzers implement a plugin interface so the community can add more (Django, Rails, etc.).

### Policy file: `.focal.yml`

```yaml
version: 1
default_tier: 3

tiers:
  1:
    paths: ["src/auth/**", "src/billing/**", "prisma/migrations/**", "infra/**"]
    signals: [pii_access, auth_change, secrets, sql_raw, crypto]
    complexity: { cyclomatic_gt: 15, nesting_gt: 4 }
  2:
    paths: ["src/services/**"]
    complexity: { cyclomatic_gt: 7 }
  3:
    paths: ["**/*.test.ts", "**/*.md", "**/generated/**"]

pii:
  prisma_annotation: "@pii"
  fields: ["User.email", "User.ssn", "Account.routingNumber"]

llm:
  provider: anthropic        # anthropic | openai | bedrock | ollama
  model: claude-sonnet-5-5
  mode: escalate_only        # escalate_only | off
```

- `llm.mode: off` gives a fully deterministic mode for teams that cannot send code to any model.
- An invalid policy file produces an error check run with the parse message. Focal never silently falls back to defaults.

## 5. Review UI

### Inbox

PRs where the user is a requested reviewer, plus followed repos. Sorted by highest tier, then age.

```
🔴 #412 Add CSV user export          3 T1 · 2 T2 · 14 T3   2h ago
🟡 #409 Refactor payment retries     0 T1 · 5 T2 · 8 T3    5h ago
🟢 #415 Bump deps, fix lint          low tier only         10m ago
⚪ #401 WIP onboarding               classifying...
```

### PR view

Tier-sorted diff instead of GitHub's file order.

```
#412 Add CSV user export                    [Comment] [Approve] [Merge ▾]
Summary (agent): Adds admin CSV export of users incl. SSN. 1 concern.

▼ TIER 1 — needs your review (3)                       reviewed 1/3
  src/users/export.ts:42-67  exportUsers()                     👍 👎
  why: reads User.ssn (@pii) · path src/users/** · llm: unencrypted CSV
  agent: ⚠ SSN written in plaintext; consider masking
  [diff with full function context]                [✓ Mark reviewed]
▶ TIER 2 — agent reviewed, worth a glance (2)
▶ TIER 3 — trivial (14)                               agent: no issues
```

- **Mark reviewed** applies per T1 hunk. It tracks progress only and never blocks. The Approve button shows unreviewed T1 counts, e.g. "Approve (2 T1 unreviewed)".
- **Approve, comment, merge** go through the GitHub API as the logged-in user. Inline comments sync to GitHub review comments.
- **Agent comments** stay in Focal by default. Posting them to GitHub is opt-in later.
- **PR updated after review:** banner "New changes since your review", only new or changed hunks are highlighted.
- **Stale classification:** while a new SHA is classifying, the previous result stays visible but dimmed.

### Feedback

- 👍: one click.
- 👎: inline picker "Should be [T1/T2/T3]" plus an optional note.
- Feedback and review marks attach to a **hunk fingerprint** (file + symbol + content hash). Unchanged hunks keep their feedback across pushes. Changed hunks are reclassified, and old feedback stays in history.

### Dashboard

- Accuracy per tier, with **missed-T1 rate** as the headline metric.
- Most-corrected rules and paths.
- Policy suggestions with evidence and an "Open PR" button.
- Usage: PRs reviewed in Focal vs merged directly in GitHub, median time to review, how often low tiers are expanded.

### Feedback loop

Measure and suggest. Focal detects patterns in corrections (e.g. "`src/billing/**` bumped to T1 eight times") and proposes a `.focal.yml` patch. A human opens and merges the PR. Tiering stays deterministic and versioned in git. Feedback never changes classifier behavior directly.

## 6. Server

### Auth

- The server is a **GitHub App**, created via GitHub's App manifest flow from the Focal setup page.
- User login uses GitHub App user-to-server OAuth. Every approve, comment and merge is performed as the user, with their permissions.
- Webhooks (`pull_request`, `pull_request_review`) keep PR state current and record whether a PR was merged via Focal or directly in GitHub.
- **Action to server** auth uses GitHub Actions OIDC. The server verifies the token's repository claim matches an installed repo. No shared secrets.
- User tokens are encrypted at rest (AES-GCM, key from `FOCAL_SECRET_KEY`).

### Data model

```
repos            id, gh_id, owner, name, installed_at
prs              id, repo_id, number, head_sha, state, merged_via (focal|github|null)
classifications  id, pr_id, head_sha, policy_hash, core_version, created_at
hunks            id, classification_id, fingerprint, file, start_line, end_line,
                 symbol, tier, reasons (json), agent_comments (json)
feedback         id, hunk_fingerprint, user_id, verdict (up|down),
                 corrected_tier, note, created_at
review_marks     id, pr_id, hunk_fingerprint, user_id, created_at
events           id, user_id, type (view|expand|approve|merge|...), pr_id, meta, at
suggestions      id, repo_id, kind, diff (yaml patch), evidence (json),
                 status (open|pr_opened|dismissed), gh_pr_number
users            id, gh_id, login, token_enc
```

- **No source code is stored.** Hunks hold line ranges, fingerprint, symbol, reasons and agent comments. The UI fetches diffs live from GitHub. Focal's database never holds PII-adjacent code.
- `policy_hash` and `core_version` make accuracy comparable across policy and classifier changes.

## 7. Deployment

```bash
docker run -p 3000:3000 -v focal-data:/data \
  -e FOCAL_SECRET_KEY=... ghcr.io/<org>/focal
# open localhost:3000 -> "Create GitHub App" -> done
```

- One image serves API and web UI. SQLite at `/data` by default. `DATABASE_URL` switches to Postgres.
- Action setup is ~10 lines of workflow YAML:

```yaml
- uses: <org>/focal-action@v1
  with:
    server-url: https://focal.example.com   # optional
    anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

- **Trial mode:** without `server-url`, the Action only posts the check run summary. Zero infrastructure.

## 8. Error handling

| Failure | Behavior |
|---|---|
| LLM down, rate limited or no key | Rules + analyzers only. PR marked `degraded: llm`. Safe because the rule floor holds. |
| Fork PR (no secrets) | Rules-only mode. OIDC still works for the server POST. |
| Server unreachable | Action still posts check run and uploads the result as a workflow artifact. Server backfills on next webhook. |
| Invalid `.focal.yml` | Error check run with parse message. No silent defaults. |
| Huge PR (> configurable hunk limit) | Rules on all hunks, LLM only on hunks with signals or high complexity. Banner "partial LLM coverage". |
| Unknown language / parse failure | Line hunks + rules + LLM, marked `parser: fallback`. |
| GitHub merge fails | Show GitHub's error verbatim with a link to the PR. |

### Security

- PR content is untrusted LLM input. Prompt injection cannot lower a tier because of `escalate_only`. Worst case is a raised tier or a misleading reason.
- Agent comments and reasons render as plain text, never HTML.
- Least-privilege GitHub App permissions: contents read, pull requests write, checks write, metadata read.

## 9. Testing

- **Unit:** splitter (fixture diffs per language), rule engine, tier resolution (LLM never lowers), policy parsing, fingerprinting.
- **Classifier eval harness** (most important):
  - Golden corpus of labeled diffs. Headline metric is missed-T1 rate; CI fails above a threshold (`--max-missed-t1`, 0 to 1).
  - `--corpus <dir>` runs another corpus, e.g. the git-ignored `eval/corpus-local` for private cases.
  - Backtest on a real repo's merged PR history for a baseline before rollout.
  - 👎 feedback exports into the corpus.
- **Integration:** Action against a fixture repo; server contract tests on `ClassificationResult v1`.
- **E2E:** Playwright on the UI against a mocked GitHub API.

## 10. v1 scope

| In | Out (later) |
|---|---|
| core: tree-sitter splitter (TS/JS, Python, Go), rules, prisma + ts-auth analyzers, LLM escalate | More analyzers (Django, Rails, ...) |
| Action with trial mode | GitLab, Bitbucket |
| Server: GitHub App, OIDC, SQLite/Postgres | Roles and permissions beyond GitHub's |
| UI: inbox, tier-sorted PR view, mark reviewed, approve/comment/merge, 👍/👎 | Posting agent comments to GitHub |
| Accuracy and usage dashboard | Automatic opening of suggestion PRs |
| Eval harness and golden corpus | Slack and notification integrations |

## 11. Suggested build order

1. `core` + eval harness (prove classification accuracy on real PRs first)
2. `action` with trial mode
3. `server` (GitHub App, OIDC ingest, data model)
4. `web` (inbox, PR view, feedback)
5. Dashboard and policy suggestions
