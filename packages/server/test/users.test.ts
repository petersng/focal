import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSealer } from "../src/crypto.js";
import {
  createSession,
  deleteSession,
  deleteUserSessions,
  findSession,
  hashSessionId,
  pruneExpiredSessions,
} from "../src/store/sessions.js";
import { getUser, updateTokens, upsertUser } from "../src/store/users.js";
import { testDb } from "./db.js";

const sealer = createSealer(Buffer.alloc(32, 1));
let t: Awaited<ReturnType<typeof testDb>>;
beforeAll(async () => (t = await testDb()));
afterAll(() => t.close());

const tokens = { token: "gho_a", refreshToken: "ghr_a", expiresAt: new Date("2030-01-01T00:00:00Z") };

describe("users", () => {
  it("upserts by GitHub id and stores tokens encrypted", async () => {
    const id = await upsertUser(t.db, sealer, { githubId: 42, login: "alice", avatarUrl: "https://a", tokens });
    const again = await upsertUser(t.db, sealer, { githubId: 42, login: "alice2", avatarUrl: "https://b", tokens });
    expect(again).toBe(id);
    const u = await getUser(t.db, sealer, id);
    expect(u).toMatchObject({ login: "alice2", avatarUrl: "https://b", tokens });
    const { rows } = await t.db.query<{ token_enc: Buffer }>("select token_enc from users where id = $1", [id]);
    expect(rows[0]!.token_enc.includes(Buffer.from("gho_a"))).toBe(false);
  });

  it("updates tokens", async () => {
    const id = await upsertUser(t.db, sealer, { githubId: 43, login: "bob", avatarUrl: "", tokens });
    await updateTokens(t.db, sealer, id, { token: "gho_b", refreshToken: null, expiresAt: null });
    expect((await getUser(t.db, sealer, id))!.tokens).toEqual({ token: "gho_b", refreshToken: null, expiresAt: null });
  });
});

describe("sessions", () => {
  it("stores only a hash and finds by the raw id", async () => {
    const userId = await upsertUser(t.db, sealer, { githubId: 44, login: "carol", avatarUrl: "", tokens });
    const raw = await createSession(t.db, userId);
    expect(raw).toMatch(/^[\w-]{43}$/);
    const { rows } = await t.db.query<{ id: string }>("select id from sessions");
    expect(rows.map((r) => r.id)).toContain(hashSessionId(raw));
    expect(rows.map((r) => r.id)).not.toContain(raw);
    expect(await findSession(t.db, raw)).toEqual({ userId });
    await deleteSession(t.db, raw);
    expect(await findSession(t.db, raw)).toBeNull();
  });

  it("ignores expired sessions and deletes all of a user's sessions", async () => {
    const userId = await upsertUser(t.db, sealer, { githubId: 45, login: "dan", avatarUrl: "", tokens });
    const raw = await createSession(t.db, userId);
    await t.db.query("update sessions set expires_at = now() - interval '1 second' where id = $1", [
      hashSessionId(raw),
    ]);
    expect(await findSession(t.db, raw)).toBeNull();
    const live = await createSession(t.db, userId);
    await deleteUserSessions(t.db, userId);
    expect(await findSession(t.db, live)).toBeNull();
  });

  it("prunes expired sessions only", async () => {
    const userId = await upsertUser(t.db, sealer, { githubId: 46, login: "erin", avatarUrl: "", tokens });
    const old = await createSession(t.db, userId);
    const live = await createSession(t.db, userId);
    await t.db.query("update sessions set expires_at = now() - interval '1 day' where id = $1", [hashSessionId(old)]);
    await pruneExpiredSessions(t.db);
    const { rows } = await t.db.query<{ id: string }>("select id from sessions");
    expect(rows.map((r) => r.id)).toContain(hashSessionId(live));
    expect(rows.map((r) => r.id)).not.toContain(hashSessionId(old));
  });
});
