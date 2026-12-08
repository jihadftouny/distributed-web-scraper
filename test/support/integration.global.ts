import { Redis } from "ioredis";
import pg from "pg";

import { createPool, runMigrations } from "../../src/shared/db.js";
import { createLogger, setLogLevel } from "../../src/shared/logger.js";
import { assertTestTargets, databaseName, DATABASE_URL, postgresAvailable, REDIS_URL, redisAvailable } from "./services.js";

/**
 * Global setup of the integration project (vitest.config.ts), run once per
 * `npm run test:integration`:
 *   1. the guard: refuses to run unless the targets are test ones (services.ts);
 *   2. Postgres: drops and re-creates the test database, then migrates it, so
 *      every run starts from an empty schema at the latest migration;
 *   3. Redis: empties the test db (never db 0).
 * Its teardown checks the tests cleaned up after themselves: any row left in
 * the data tables, or any key left in the test Redis db, fails the run and is
 * listed (each test deletes what it wrote; docs/testing.md).
 */
const log = createLogger("integration-setup");
setLogLevel((process.env.LOG_LEVEL as "debug" | "info" | "warn" | "error" | undefined) ?? "info");

/** The tables a test may write to. schema_migrations is the schema's own record, not data. */
const DATA_TABLES = ["kg_evidence", "kg_edge", "kg_alias", "kg_node", "kg_extractions", "kg_rejections", "kg_merges", "chunks", "embeddings", "model_calls", "links", "blocks", "versions", "rejections", "pages_raw"] as const;

export default async function setup(): Promise<() => Promise<void>> {
  assertTestTargets();
  const db = databaseName(DATABASE_URL);
  log.info("test targets", { database: db, redisDb: new URL(REDIS_URL).pathname.slice(1), postgres: redact(DATABASE_URL), redis: REDIS_URL });

  const havePostgres = await postgresAvailableOnServer();
  if (havePostgres) {
    await recreateDatabase(db);
    const pool = createPool(DATABASE_URL);
    try {
      const applied = await runMigrations(pool);
      log.info("test database migrated", { database: db, migrations: applied.length });
    } finally {
      await pool.end();
    }
  }
  const haveRedis = await redisAvailable();
  if (haveRedis) {
    const redis = new Redis(REDIS_URL);
    try {
      const before = await redis.dbsize();
      await redis.flushdb();
      log.info("test Redis db emptied", { db: new URL(REDIS_URL).pathname.slice(1), keysRemoved: before });
    } finally {
      redis.disconnect();
    }
  }

  return async function teardown(): Promise<void> {
    const leftovers: string[] = [];
    if (havePostgres && (await postgresAvailable())) {
      const client = new pg.Client({ connectionString: DATABASE_URL });
      await client.connect();
      try {
        for (const table of DATA_TABLES) {
          const { rows } = await client.query<{ count: string }>(`SELECT count(*) FROM ${table}`);
          const count = Number(rows[0]!.count);
          if (count > 0) {
            const sites = !["versions", "rejections", "pages_raw"].includes(table) ? [] : (await client.query<{ site: string }>(`SELECT DISTINCT site FROM ${table} ORDER BY site LIMIT 10`)).rows.map((r) => r.site);
            leftovers.push(`${table}: ${count} row(s)${sites.length ? ` (sites ${sites.join(", ")})` : ""}`);
          }
        }
      } finally {
        await client.end();
      }
    }
    if (haveRedis) {
      const redis = new Redis(REDIS_URL);
      try {
        const keys = await redis.keys("*");
        if (keys.length > 0) leftovers.push(`Redis: ${keys.length} key(s) (${keys.sort().slice(0, 10).join(", ")}${keys.length > 10 ? ", ..." : ""})`);
      } finally {
        redis.disconnect();
      }
    }
    if (leftovers.length > 0) {
      log.error("the integration tests left data behind", { leftovers: leftovers.join("; ") });
      throw new Error(`[integration] tests left data behind (each test deletes what it wrote): ${leftovers.join("; ")}`);
    }
    log.info("no data left behind", { database: db, tables: DATA_TABLES.join(","), redis: REDIS_URL });
  };
}

/** True when the Postgres server answers (on its maintenance database: the test database may not exist yet). */
async function postgresAvailableOnServer(): Promise<boolean> {
  const client = new pg.Client({ connectionString: maintenanceUrl(), connectionTimeoutMillis: 1000 });
  try {
    await client.connect();
    return true;
  } catch {
    // Let the usual probe decide: skip locally with a note, fail under REQUIRE_INTEGRATION.
    return postgresAvailable();
  } finally {
    await client.end().catch(() => {});
  }
}

/** DROP and CREATE the test database (the guard already checked its name ends in _test). */
async function recreateDatabase(db: string): Promise<void> {
  if (!/^[A-Za-z0-9_]+_test$/.test(db)) throw new Error(`[integration] refusing to recreate the database "${db}"`);
  const client = new pg.Client({ connectionString: maintenanceUrl() });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${db}"`);
    log.info("test database created fresh", { database: db });
  } finally {
    await client.end();
  }
}

/** The same server, its `postgres` maintenance database. */
function maintenanceUrl(): string {
  const url = new URL(DATABASE_URL);
  url.pathname = "/postgres";
  return url.toString();
}

function redact(url: string): string {
  const parsed = new URL(url);
  if (parsed.password) parsed.password = "***";
  return parsed.toString();
}
