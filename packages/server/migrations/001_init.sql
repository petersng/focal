create table users (
  id bigserial primary key,
  github_id bigint unique not null,
  login text not null,
  avatar_url text not null default '',
  token_enc bytea not null,
  refresh_enc bytea,
  token_expires_at timestamptz,
  created_at timestamptz not null default now()
);

create table sessions (
  id text primary key,
  user_id bigint not null references users on delete cascade,
  expires_at timestamptz not null
);
create index sessions_user on sessions (user_id);

-- Each claim of a job gets a fresh token, so a worker can only write to the run it claimed.
create sequence classification_claims;

create table classifications (
  id bigserial primary key,
  repo text not null,
  pr int not null,
  head_sha text not null,
  policy_hash text not null,
  core_version text not null,
  status text not null check (status in ('queued', 'running', 'done', 'failed')),
  attempts int not null default 0,
  claim bigint,
  result jsonb,
  error text,
  created_by bigint references users on delete set null,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  unique (repo, pr, head_sha, policy_hash, core_version)
);
create index classifications_queue on classifications (created_at) where status = 'queued';
create index classifications_pr on classifications (repo, pr, created_at desc);
create index classifications_running on classifications (started_at) where status = 'running';
create index classifications_active_user on classifications (created_by) where status in ('queued', 'running');

create table feedback (
  id bigserial primary key,
  classification_id bigint not null references classifications on delete cascade,
  fingerprint text not null,
  user_id bigint not null references users on delete cascade,
  kind text not null check (kind in ('vote', 'reviewed')),
  vote text check (vote in ('up', 'down')),
  correct_tier int check (correct_tier in (1, 2, 3)),
  note text check (length(note) <= 2000),
  reviewed boolean,
  created_at timestamptz not null default now(),
  check (kind <> 'vote' or (vote is not null and (vote = 'up' or correct_tier is not null))),
  check (kind <> 'reviewed' or reviewed is not null)
);
create index feedback_lookup on feedback (classification_id, fingerprint, user_id, kind, id desc);
