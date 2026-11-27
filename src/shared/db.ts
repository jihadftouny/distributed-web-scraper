import pg from "pg";

import { createLogger } from "./logger.js";

const log = createLogger("db");

export type Pool = pg.Pool;

export function createPool(connectionString: string): Pool {
  return new pg.Pool({ connectionString, max: 5 });
}

/**
 * Schema changes, in order. Applied ones are recorded in schema_migrations and
 * never run again. To change the schema, ADD a migration; never edit one that
 * has already run somewhere.
 *
 * Kept in TypeScript (not .sql files) so they compile into dist/ and reach the
 * Docker image with no extra copy step.
 */
export const MIGRATIONS: ReadonlyArray<{ id: string; sql: string }> = [
  {
    id: "001_pages_raw",
    sql: `
      CREATE TABLE pages_raw (
        id            BIGSERIAL   PRIMARY KEY,
        url           TEXT        NOT NULL UNIQUE,  -- normalized URL; UNIQUE makes a second save update, not duplicate
        site          TEXT        NOT NULL,
        final_url     TEXT        NOT NULL,         -- where redirects ended
        status_code   INTEGER     NOT NULL,
        content_type  TEXT,
        etag          TEXT,                         -- kept for M5: skip unchanged pages on a re-crawl
        last_modified TEXT,
        html          TEXT        NOT NULL,
        bytes         INTEGER     NOT NULL,
        render_mode   TEXT        NOT NULL CHECK (render_mode IN ('static', 'browser')),
        fetched_at    TIMESTAMPTZ NOT NULL,
        duration_ms   INTEGER     NOT NULL
      );
    `,
  },
];

/** Any fixed number; it names the lock that only migrations use. */
const MIGRATION_LOCK_ID = 727_001;

/**
 * Applies the migrations that haven't run yet. Safe when several containers
 * start at once (M3): a Postgres advisory lock lets exactly one of them run
 * the migrations while the others wait, then find nothing left to do.
 * Taking the lock is one step inside Postgres, so there is no gap between
 * "is anyone migrating?" and "I am".
 */
export async function runMigrations(pool: Pool): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    log.debug("waiting for the migration lock");
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    const { rows } = await client.query<{ id: string }>("SELECT id FROM schema_migrations");
    const done = new Set(rows.map((row) => row.id));

    for (const migration of MIGRATIONS) {
      if (done.has(migration.id)) continue;
      log.info("applying migration", { id: migration.id });
      try {
        await client.query("BEGIN");
        await client.query(migration.sql);
        await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [migration.id]);
        await client.query("COMMIT");
        applied.push(migration.id);
      } catch (error) {
        await client.query("ROLLBACK");
        log.error("migration failed, rolled back", { id: migration.id, error });
        throw error;
      }
    }
    log.info("schema up to date", { applied: applied.length, total: MIGRATIONS.length });
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]).catch((error: unknown) => {
      log.warn("could not release the migration lock (it is released when the connection closes)", { error });
    });
    client.release();
  }
}
