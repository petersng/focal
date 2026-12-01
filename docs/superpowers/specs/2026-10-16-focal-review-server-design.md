# Focal Review Server: Design Spec

**Date:** 2026-10-16
**Status:** Draft, pending review
**Builds on:** `2026-10-14-focal-design.md` (core), `2026-10-14-focal-cli-design.md` (CLI)
**Supersedes:** `2026-10-14-focal-review-ui-design.md` (local `focal review`, never merged)

## 1. Purpose

A hosted web app where a reviewer browses open PRs across an org and sees each one tiered: tier 1 first, with the diff, reasons and agent comments, plus feedback on each hunk. It is how Focal is vetted on real PRs before any repo is changed: no workflow, Action or webhook in any repo. The only per-repo input is an optional `.focal.yml` on the base branch.

First deployment: Render, one GitHub App installed on one org.

### Goals

- Log in with GitHub and see only repos and PRs the user can read on GitHub.
- Classify a PR on demand and cache the result per head SHA, policy and core version.
- Shared, attributed feedback (👍/👎 with the correct tier, mark reviewed) to tune policies and feed the eval corpus later.

### Out of scope (this slice)

- GitHub Action, check runs, webhooks, background classification of all PRs.
- Approve, comment or merge from the UI.
- Accuracy dashboard, policy suggestions, feedback export to eval cases.
- Self-hosted setup page (App manifest flow).
- The local `focal review` command.

## 2. Architecture

```
Browser ─▶ Render web service (Node)
             ├─ Hono API + static web build (packages/web)
             ├─ GitHub App user OAuth (login) and installation tokens (worker)
             ├─ in-process worker: claims jobs, runs core.classify
             └─ Render Postgres: users, sessions, classifications, feedback
```

### Packages

```
packages/
  core/      unchanged
  github/    NEW: GitHub read helpers shared by cli and server (moved from cli/src/github.ts)
             and preparePr(): PR info + diff + base-branch policy + classify inputs
  cli/       uses @focal-review/github; behaviour unchanged
  server/    NEW: Hono app, auth, access checks, job queue, worker, SQL migrations
  web/       NEW: React + Vite: inbox and PR view
```

- `preparePr()` is the one place that turns `owner/repo#N` plus an Octokit into `{ pr, diff, policy }`. `focal check` and the worker both call it, so the CLI and the server classify identically.
- `redact` and the text sanitizers stay in their current homes and are imported, not copied.
- Zod schemas for API responses and request bodies live in `packages/server/src/api/schema.ts`; the web app imports them type-only.

## 3. Auth

### GitHub App

Public (installable by other accounts), no webhook.

- Permissions: repository Contents read, Pull requests read, Metadata read.
- Callback URL: `${FOCAL_BASE_URL}/auth/callback`. "Expire user authorization tokens" on (refresh tokens).

### Login

1. `GET /auth/login`: random `state` in a 10-minute `HttpOnly` cookie, redirect to GitHub's authorize URL.
2. `GET /auth/callback`: `state` must match the cookie (constant-time). Exchange the code, fetch `GET /user`.
3. Org allowlist: `FOCAL_ALLOWED_ORGS` is required (comma-separated account logins, or `*` for any account; startup fails if it is missing or empty). Unless it is `*`, the user must have at least one installation of the App on one of those accounts that they can see (`GET /user/installations`). Otherwise 403 "Not allowed". The deployer sets it to their own org(s), so strangers who install the public App cannot spend the LLM key.
4. Upsert the user, store access and refresh tokens encrypted (AES-256-GCM, key from `FOCAL_SECRET_KEY`, random 12-byte IV per value).
5. Create a session row; set cookie `focal_session` (random 32 bytes, base64url): `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, 30 days. The cookie holds only the session id.

`POST /auth/logout` deletes the session row and clears the cookie.

User token refresh: on a GitHub 401, refresh once and retry. A failed refresh deletes the session; the API answers 401 and the web app redirects to login.

### Access checks

Checked on every request, never cached beyond the request:

- **Repo list:** for each App installation the user can see, `GET /user/installations/{id}/repositories` with the user token. Only repos under `FOCAL_ALLOWED_ORGS` accounts (all accounts when it is `*`).
- **Any repo or PR route:** `GET /repos/{owner}/{repo}` with the user token. A 404 or 403 from GitHub becomes a 404 from Focal, with no hint whether the repo exists.
- **Worker:** uses an installation token (App JWT, then `POST /app/installations/{id}/access_tokens`, scoped to that one repo, read-only). Jobs are only created after the requesting user passed the repo check.

## 4. Data

Postgres, plain SQL migrations in `packages/server/migrations/NNN_name.sql`, applied on boot inside a transaction holding `pg_advisory_lock`. Access through `pg` with typed query helpers; no ORM.

```sql
users (
  id bigserial primary key,
  github_id bigint unique not null,
  login text not null,
  token_enc bytea not null, refresh_enc bytea, token_expires_at timestamptz,
  created_at timestamptz not null default now()
)

sessions (
  id text primary key,                 -- sha256 of the cookie value
  user_id bigint not null references users on delete cascade,
  expires_at timestamptz not null
)

classifications (
  id bigserial primary key,
  repo text not null, pr int not null, head_sha text not null,
  policy_hash text not null, core_version text not null,
  status text not null check (status in ('queued','running','done','failed')),
  attempts int not null default 0,
  result jsonb, error text,
  created_by bigint references users,
  created_at timestamptz not null default now(),
  started_at timestamptz, finished_at timestamptz,
  unique (repo, pr, head_sha, policy_hash, core_version)
)

feedback (
  id bigserial primary key,
  classification_id bigint not null references classifications on delete cascade,
  fingerprint text not null,
  user_id bigint not null references users,
  kind text not null check (kind in ('vote','reviewed')),
  vote text check (vote in ('up','down')),
  correct_tier int check (correct_tier in (1,2,3)),
  note text check (length(note) <= 2000),
  reviewed boolean,
  created_at timestamptz not null default now()
)
```

- Sessions store a hash of the cookie, so a database leak does not yield live sessions.
- `result` is the existing `ClassificationResult` (file paths, symbols, line ranges, reasons, LLM comments and summary). No diff or file text is stored.
- Feedback is append-only. The current state is the latest row per `(classification_id, fingerprint, user_id, kind)`. A 👎 requires `correct_tier`.
- `policy_hash` and `core_version` come from the worker's `preparePr()` call. To look up a cached result without classifying, the API resolves the current head SHA and base-branch policy hash first (one PR fetch and one file read).

### Jobs

The `classifications` row is the job.

- `POST /api/repos/:owner/:repo/pulls/:n/classify` inserts `queued` with `ON CONFLICT DO NOTHING` on the unique key, so double clicks and concurrent users share one job. `?rerun=1` deletes a `done` or `failed` row for the same key first (rate limited, section 6).
- The worker loop polls every second: `UPDATE ... SET status='running', started_at=now(), attempts=attempts+1 WHERE id = (SELECT id FROM classifications WHERE status='queued' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`. At most 2 jobs run at once per process.
- A job finishes as `done` with `result`, or `failed` with a short, redacted `error`.
- Recovery: on each poll, rows `running` for more than 10 minutes go back to `queued` if `attempts < 2`, otherwise `failed` with "Classification timed out".
- If the head SHA moved while a job ran, the result is still stored under the SHA it classified; the UI shows it as stale.

## 5. API

All JSON, all under a valid session except `/auth/*` and `/healthz`.

| Method | Path | Returns |
|---|---|---|
| GET | `/api/me` | `{ login, avatarUrl }` |
| GET | `/api/repos` | Repos the user can read via the App |
| GET | `/api/repos/:o/:r/pulls` | Open PRs: number, title, author, draft, updatedAt, headSha, and the latest classification for that head SHA (status, tier counts, stale flag) |
| GET | `/api/repos/:o/:r/pulls/:n` | PR info plus the current classification (any status) for the current head SHA and policy, or the newest older one marked stale |
| POST | `/api/repos/:o/:r/pulls/:n/classify` | The job row (`queued` or existing) |
| GET | `/api/classifications/:id/feedback` | Folded feedback: per fingerprint, the caller's vote and reviewed state plus everyone's up/down counts |
| POST | `/api/classifications/:id/feedback` | Saves one vote or reviewed record |

The diff is not served by Focal. The web app fetches it from `GET /api/repos/:o/:r/pulls/:n/diff`, which proxies GitHub's diff with the user's token (streamed, capped at 5 MB; GitHub 406/422 responses and diffs over 5 MB are reported as "too large", with HTTP 413 on this route and a failed job with "diff is too large to classify" in the worker), so the browser never holds a GitHub token and Focal never stores the text.

Every `:o/:r` route runs the repo access check first. `/api/classifications/:id/*` loads the row and runs the check on its repo.

## 6. Security

- **CSRF:** `SameSite=Lax` cookie, plus every non-GET request must send `Content-Type: application/json` and an `Origin` equal to `FOCAL_BASE_URL`. No CORS headers.
- **Headers on every response:** `Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://avatars.githubusercontent.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://github.com`, `Strict-Transport-Security: max-age=31536000`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
- **Input:** bodies at most 16 KB, validated with Zod. Feedback only for fingerprints present in that classification's `result`. Route params validated (`REPO_PATTERN` from the CLI, positive integer PR numbers).
- **Rendering:** all repo, PR, LLM and diff text renders as React text nodes. No `dangerouslySetInnerHTML`, no markdown. Links are only built from validated `https://github.com/` URLs.
- **Secrets:** GitHub tokens encrypted at rest. `ANTHROPIC_API_KEY`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_CLIENT_SECRET` and `FOCAL_SECRET_KEY` exist only in Render env vars. Logs and stored job errors go through `redact` with all of them. Error responses are `{ "error": "<message>" }` without stacks.
- **Cost limits:** at most 3 `queued` or `running` jobs created by one user at a time (429 beyond that). Re-run at most once a minute per PR. The policy's `llm.max_hunks` cap applies as in the CLI.

## 7. Web UI (`packages/web`)

React + Vite + TypeScript, no UI kit, React Router. Light and dark via `prefers-color-scheme`.

### Inbox (`/`)

- Repo picker (multi-select) from `/api/repos`. Selection remembered in `localStorage`. Default: all repos, loaded lazily in batches of 5 to limit GitHub calls.
- One table: repo, `#N` title, author, draft badge, updated time, tier counts (`3 T1 · 2 T2 · 14 T3`) when classified for the current head, "stale" when only an older SHA is classified, otherwise "Not classified" with a **Classify** button.
- Sort: PRs with T1 hunks first, then most recently updated. Drafts hidden behind a toggle. Text filter on title, author filter.

### PR view (`/:owner/:repo/pull/:n`)

- `queued` or `running`: progress state, polls every 2 seconds. `failed`: the error and **Retry**.
- Header: title, `owner/repo#N`, short head SHA, tier counts, degraded or partial-LLM badge, agent summary, policy hash and core version, **Open in GitHub**, **Re-run**.
- No T1 or T2 hunks: green "Low tier only" banner.
- **Tier 1** expanded with `Reviewed n/m`. Each hunk card:
  - `file:start-end · symbol()`, linked to the file at the head SHA on GitHub.
  - Reasons with their source tag (`rule`, `analyzer:<name>`, `llm`) and agent comments with severity.
  - Diff table with old and new line numbers. Comments that name a line render under it.
  - "Mark reviewed" checkbox.
  - 👍 / 👎 with everyone's counts. 👎 opens an inline form: correct tier (required) and optional note.
- **Tier 2** and **Tier 3** collapsed, same cards without "Mark reviewed".
- Keyboard: `j`/`k` move between cards, `x` toggles reviewed on the focused T1 card.
- A failed save shows a dismissable banner and keeps the control visibly unsaved.

### Diff mapping

`mapHunkDiff(diff, hunk)` in `packages/web/src/diff.ts`: parses the unified diff with core's `parseUnifiedDiff` and returns, for each hunk, the lines of its file whose new line is in `[startLine, endLine]`, deletions anchored in that range, and up to 3 context lines each side. Capped at 2,000 lines per hunk with a trailing `... N more lines` row. A hunk with no lines (binary, deleted file) shows "No diff available".

## 8. Errors

| Case | Behaviour |
|---|---|
| GitHub 401 on user token | Refresh once; on failure delete session, API 401, UI redirects to login |
| User has no access | 404 |
| Invalid `.focal.yml` on base branch | Job `failed` with the policy error message |
| No `.focal.yml` | Default policy, as in the CLI |
| LLM unavailable or no key | Rules-only result marked degraded (core behaviour) |
| Worker crash or deploy mid-job | Stale `running` retried once, then `failed` |
| Diff over GitHub's limits | Job `failed` with GitHub's message |
| Postgres down | `/healthz` 503; API 503 |

## 9. Deploy (Render)

- One web service (Node 22, `pnpm build`, start `node packages/server/dist/index.js`) and one Render Postgres instance.
- `render.yaml` blueprint in the repo root. Health check `/healthz` (checks the database).
- Env: `DATABASE_URL`, `FOCAL_BASE_URL`, `FOCAL_SECRET_KEY` (32 random bytes, base64), `FOCAL_ALLOWED_ORGS` (required), `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `ANTHROPIC_API_KEY`. Startup fails fast, naming any missing variable.
- The LLM provider and model come from each repo's policy as in the CLI; the server only supplies credentials.
- README section: creating the GitHub App (permissions, callback URL, token expiry), installing it, and deploying the blueprint.

## 10. Testing

- **github package:** existing CLI GitHub tests move with the code; `preparePr()` tests with a fake Octokit. `focal check` tests stay green.
- **Server** (Vitest, real Postgres from `DATABASE_URL_TEST`; CI uses a `postgres:16` service container): fake GitHub over HTTP, fake LLM client.
  - OAuth: state mismatch rejected, org allowlist, token encryption round trip, refresh on 401, session expiry.
  - Access: 404 for repos the user cannot read, on every route family.
  - Jobs: dedupe on double submit, `SKIP LOCKED` claiming with two workers, stale `running` retry then fail, per-user limit, re-run rate limit.
  - Feedback: 👎 without tier rejected, unknown fingerprint rejected, latest-wins fold, counts.
  - Security: headers, `Origin` and content-type checks on POST, body size limit.
- **Web** (Vitest + Testing Library): inbox sort and the classified, stale and not-classified states; T1 first and expanded; reviewed progress; 👎 requires a tier; failed save stays unsaved; text is never interpreted as HTML; `mapHunkDiff` cases (range, deletions, context, cap, binary, renamed and deleted files).
- **E2E** (Playwright, Chromium, CI): server against test Postgres with the fake GitHub and fake LLM; fake OAuth login, open a PR, classify, vote 👎 with a tier, reload, vote still there.
- Repo gates unchanged: `pnpm typecheck && pnpm test && pnpm eval`, lint and format.

## 11. Later

- Feedback export to eval corpus cases.
- GitHub Action and check runs linking to the PR view (same server, OIDC ingest).
- Webhooks for background classification.
- Approve, comment and merge as the user.
- Self-hosted setup via the App manifest flow.
