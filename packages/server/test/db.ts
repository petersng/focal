import { randomBytes } from "node:crypto";
import pg from "pg";
import { createDb, migrate, type Db } from "../src/db.js";

const HINT =
  "Set DATABASE_URL_TEST, e.g. docker run -d -p 5447:5432 -e POSTGRES_PASSWORD=focal postgres:16 and " +
  "DATABASE_URL_TEST=postgres://postgres:focal@localhost:5447/postgres";

async function admin<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** A migrated database in a fresh schema, dropped on close. */
export async function testDb(): Promise<{ db: Db; close(): Promise<void> }> {
  const url = process.env.DATABASE_URL_TEST;
  if (!url) throw new Error(HINT);
  const schema = `t_${randomBytes(6).toString("hex")}`;
  await admin(url, (c) => c.query(`create schema ${schema}`));
  const db = createDb(url, schema);
  await migrate(db);
  return {
    db,
    close: async () => {
      await db.end();
      await admin(url, (c) => c.query(`drop schema ${schema} cascade`));
    },
  };
}
