import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db.js";

export const SESSION_DAYS = 30;

/** 32 random bytes, base64url: the cookie value. */
export const newSessionId = (): string => randomBytes(32).toString("base64url");

/** The stored form of a session id, so a database leak yields no live sessions. */
export const hashSessionId = (raw: string): string => createHash("sha256").update(raw).digest("hex");

/**
 * Creates a session that expires after `SESSION_DAYS`.
 * @returns The raw id to put in the cookie.
 */
export async function createSession(db: Db, userId: number): Promise<string> {
  const raw = newSessionId();
  await db.query("insert into sessions (id, user_id, expires_at) values ($1, $2, now() + make_interval(days => $3))", [
    hashSessionId(raw),
    userId,
    SESSION_DAYS,
  ]);
  return raw;
}

/** The session's user, or null when unknown or expired. */
export async function findSession(db: Db, raw: string): Promise<{ userId: number } | null> {
  const { rows } = await db.query<{ user_id: string }>(
    "select user_id from sessions where id = $1 and expires_at > now()",
    [hashSessionId(raw)],
  );
  return rows[0] ? { userId: Number(rows[0].user_id) } : null;
}

/** Deletes one session, e.g. on logout. */
export async function deleteSession(db: Db, raw: string): Promise<void> {
  await db.query("delete from sessions where id = $1", [hashSessionId(raw)]);
}

/** Logs a user out everywhere, e.g. after GitHub revoked their authorization. */
export async function deleteUserSessions(db: Db, userId: number): Promise<void> {
  await db.query("delete from sessions where user_id = $1", [userId]);
}

/** Removes expired sessions, which `findSession` already ignores. */
export async function pruneExpiredSessions(db: Db): Promise<void> {
  await db.query("delete from sessions where expires_at < now()");
}
