import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

/** Connection pool. Queries use `$n` parameters only; never interpolate values. */
export type Db = pg.Pool;

const MIGRATIONS = new URL("../migrations/", import.meta.url);
const LOCK_ID = 7_142_001;

/**
 * Creates a pool. `schema` sets the search path (tests use one schema per file).
 * @param schema Must be a plain identifier; callers pass generated names only.
 * @param onError Called when an idle pooled connection fails.
 */
export function createDb(url: string, schema?: string, onError: (err: Error) => void = () => {}): Db {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    // Fail fast instead of queueing forever when Postgres is unreachable or a query hangs.
    connectionTimeoutMillis: 5000,
    statement_timeout: 30_000,
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  });
  // An idle client dropped by Postgres emits here; without a listener Node would crash.
  pool.on("error", (err) => onError(err));
  return pool;
}

/**
 * Applies pending `migrations/NNN_name.sql` files in order, each in its own transaction,
 * while holding an advisory lock so concurrent boots do not race.
 * @returns Names of the migrations applied by this call.
 */
export async function migrate(db: Db): Promise<string[]> {
  const files = (await readdir(MIGRATIONS)).filter((f) => /^\d{3}_[\w-]+\.sql$/.test(f)).sort();
  return withClient(
    db,
    async (client) => {
      // Waiting for the lock or building an index can outlast the pool's statement timeout.
      await client.query("set statement_timeout = 0");
      await client.query("select pg_advisory_lock($1)", [LOCK_ID]);
      await client.query(
        "create table if not exists focal_migrations (name text primary key, applied_at timestamptz not null default now())",
      );
      const { rows } = await client.query<{ name: string }>("select name from focal_migrations");
      const done = new Set(rows.map((r) => r.name));
      const applied: string[] = [];
      for (const name of files.filter((f) => !done.has(f))) {
        const sql = await readFile(new URL(name, MIGRATIONS), "utf8");
        await transaction(client, async () => {
          await client.query(sql);
          await client.query("insert into focal_migrations (name) values ($1)", [name]);
        });
        applied.push(name);
      }
      return applied;
    },
    async (client) => {
      await client.query("select pg_advisory_unlock($1)", [LOCK_ID]);
      await client.query("reset statement_timeout");
    },
  );
}

const toError = (err: unknown) => (err instanceof Error ? err : new Error(String(err)));

/**
 * Runs `fn` on a pooled client, then `cleanup` (which runs even when `fn` throws).
 * When either throws, the client is destroyed instead of returned to the pool, since it may still
 * hold a lock, a session setting or an open transaction.
 * @returns What `fn` returns. Errors from `fn` win over errors from `cleanup`.
 */
export async function withClient<T>(
  db: Db,
  fn: (client: pg.PoolClient) => Promise<T>,
  cleanup?: (client: pg.PoolClient) => Promise<void>,
): Promise<T> {
  const client = await db.connect();
  let broken: Error | undefined;
  try {
    return await fn(client);
  } catch (err) {
    broken = toError(err);
    throw err;
  } finally {
    await cleanup?.(client).catch((err: unknown) => (broken ??= toError(err)));
    client.release(broken);
  }
}

/**
 * Runs `fn` inside `begin`/`commit` on `client`, rolling back when it throws.
 * A failed rollback never hides the original error; the caller should then destroy the client.
 */
export async function transaction<T>(client: pg.ClientBase, fn: () => Promise<T>): Promise<T> {
  await client.query("begin");
  try {
    const result = await fn();
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  }
}

const CONNECTION_CODES = new Set([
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
]);
const CONNECTION_MESSAGES = ["Connection terminated", "timeout exceeded when trying to connect"];

/** True for errors meaning Postgres is unreachable, restarting or dropped the connection. */
export function isConnectionError(err: unknown): boolean {
  const { code, message } = err as { code?: unknown; message?: unknown };
  return (
    (typeof code === "string" && CONNECTION_CODES.has(code)) ||
    (typeof message === "string" && CONNECTION_MESSAGES.some((m) => message.includes(m)))
  );
}
