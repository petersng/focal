import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, isConnectionError, migrate, withClient, type Db } from "../src/db.js";
import { testDb } from "./db.js";

let t: Awaited<ReturnType<typeof testDb>>;
beforeAll(async () => (t = await testDb()));
afterAll(() => t.close());

describe("migrate", () => {
  it("creates the tables once and is idempotent", async () => {
    const { rows } = await t.db.query<{ n: string }>(
      "select count(*) as n from information_schema.tables where table_schema = current_schema() and table_name in ('users','sessions','classifications','feedback')",
    );
    expect(rows[0]!.n).toBe("4");
    expect(await migrate(t.db)).toEqual([]);
  });

  it("migrates without the pool statement timeout and restores it afterwards", async () => {
    const seen: string[] = [];
    const connect = async () => {
      const client = await t.db.connect();
      const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
      (client as { query: unknown }).query = (sql: unknown, ...rest: unknown[]) => {
        if (typeof sql === "string" && /statement_timeout|pg_advisory_lock/.test(sql)) seen.push(sql);
        return query(sql, ...rest);
      };
      return client;
    };
    await migrate({ connect } as unknown as Db);
    expect(seen).toEqual(["set statement_timeout = 0", "select pg_advisory_lock($1)", "reset statement_timeout"]);
    const { rows } = await t.db.query<{ statement_timeout: string }>("show statement_timeout");
    expect(rows[0]!.statement_timeout).toBe("30s");
  });

  it("runs safely when two processes migrate at once", async () => {
    expect(await Promise.all([migrate(t.db), migrate(t.db)])).toEqual([[], []]);
  });
});

describe("connection failures", () => {
  it("reports idle pool errors to the onError callback", async () => {
    const onError = vi.fn();
    const db = createDb(process.env.DATABASE_URL_TEST!, undefined, onError);
    const boom = new Error("idle client dropped");
    db.emit("error", boom, undefined);
    expect(onError).toHaveBeenCalledWith(boom);
    await db.end();
  });

  it("destroys the connection when the advisory unlock fails", async () => {
    const client = await t.db.connect();
    const release = vi.spyOn(client, "release");
    const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
    (client as { query: unknown }).query = (sql: unknown, ...rest: unknown[]) =>
      typeof sql === "string" && sql.includes("pg_advisory_unlock")
        ? Promise.reject(new Error("unlock failed"))
        : query(sql, ...rest);
    await migrate({ connect: async () => client } as unknown as Db);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ message: "unlock failed" }));
  });

  it("keeps the original migration error when the rollback also fails", async () => {
    const release = vi.fn();
    const client = {
      release,
      query: async (sql: string) => {
        if (sql.startsWith("select name from")) return { rows: [] };
        if (sql === "rollback") throw new Error("rollback failed");
        if (sql.includes("create table users")) throw new Error("migration failed");
        return { rows: [] };
      },
    };
    await expect(migrate({ connect: async () => client } as unknown as Db)).rejects.toThrow("migration failed");
    expect(release).toHaveBeenCalled();
  });

  it("bounds connection waits and statement time", async () => {
    expect(t.db.options).toMatchObject({ connectionTimeoutMillis: 5000 });
    const { rows } = await t.db.query<{ statement_timeout: string }>("show statement_timeout");
    expect(rows[0]!.statement_timeout).toBe("30s");
  });

  it("recognises dropped and unavailable Postgres connections", () => {
    for (const code of [
      "57P01",
      "57P02",
      "57P03",
      "08001",
      "08003",
      "08004",
      "08006",
      "53300",
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "EPIPE",
      "ENOTFOUND",
    ])
      expect(isConnectionError({ code })).toBe(true);
    expect(isConnectionError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isConnectionError(new Error("timeout exceeded when trying to connect"))).toBe(true);
    expect(isConnectionError(new Error("syntax error"))).toBe(false);
    expect(isConnectionError({ code: "23505" })).toBe(false);
  });
});

describe("withClient", () => {
  const fakeDb = () => {
    const client = { release: vi.fn(), query: vi.fn() };
    return { client, db: { connect: async () => client } as unknown as Db };
  };

  it("returns the client to the pool after success and cleanup", async () => {
    const { client, db } = fakeDb();
    const cleanup = vi.fn(async () => {});
    expect(await withClient(db, async () => 7, cleanup)).toBe(7);
    expect(cleanup).toHaveBeenCalledWith(client);
    expect(client.release).toHaveBeenCalledWith(undefined);
  });

  it("destroys the client when fn throws, keeping fn's error over cleanup's", async () => {
    const { client, db } = fakeDb();
    const cleanup = vi.fn(async () => {
      throw new Error("cleanup failed");
    });
    await expect(
      withClient(
        db,
        async () => {
          throw new Error("fn failed");
        },
        cleanup,
      ),
    ).rejects.toThrow("fn failed");
    expect(cleanup).toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledWith(expect.objectContaining({ message: "fn failed" }));
  });
});
