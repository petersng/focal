import type { Sealer } from "../crypto.js";
import type { Db } from "../db.js";

/** A user's GitHub App user-to-server tokens. */
export interface UserTokens {
  token: string;
  refreshToken: string | null;
  expiresAt: Date | null;
}

/** A Focal user with decrypted GitHub tokens. */
export interface User {
  id: number;
  githubId: number;
  login: string;
  avatarUrl: string;
  tokens: UserTokens;
}

interface Row {
  id: string;
  github_id: string;
  login: string;
  avatar_url: string;
  token_enc: Buffer;
  refresh_enc: Buffer | null;
  token_expires_at: Date | null;
}

const sealTokens = (s: Sealer, t: UserTokens) => [
  s.seal(t.token),
  t.refreshToken ? s.seal(t.refreshToken) : null,
  t.expiresAt,
];

/**
 * Inserts or updates a user by GitHub id, storing tokens encrypted.
 * @returns The Focal user id.
 */
export async function upsertUser(
  db: Db,
  sealer: Sealer,
  u: { githubId: number; login: string; avatarUrl: string; tokens: UserTokens },
): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `insert into users (github_id, login, avatar_url, token_enc, refresh_enc, token_expires_at)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (github_id) do update set login = excluded.login, avatar_url = excluded.avatar_url,
       token_enc = excluded.token_enc, refresh_enc = excluded.refresh_enc, token_expires_at = excluded.token_expires_at
     returning id`,
    [u.githubId, u.login, u.avatarUrl, ...sealTokens(sealer, u.tokens)],
  );
  return Number(rows[0]!.id);
}

/** Loads a user with decrypted tokens, or null when unknown. */
export async function getUser(db: Db, sealer: Sealer, id: number): Promise<User | null> {
  const { rows } = await db.query<Row>("select * from users where id = $1", [id]);
  const r = rows[0];
  if (!r) return null;
  return {
    id: Number(r.id),
    githubId: Number(r.github_id),
    login: r.login,
    avatarUrl: r.avatar_url,
    tokens: {
      token: sealer.open(r.token_enc),
      refreshToken: r.refresh_enc ? sealer.open(r.refresh_enc) : null,
      expiresAt: r.token_expires_at,
    },
  };
}

/** Replaces a user's tokens, e.g. after a refresh. */
export async function updateTokens(db: Db, sealer: Sealer, id: number, tokens: UserTokens): Promise<void> {
  await db.query("update users set token_enc = $2, refresh_enc = $3, token_expires_at = $4 where id = $1", [
    id,
    ...sealTokens(sealer, tokens),
  ]);
}
