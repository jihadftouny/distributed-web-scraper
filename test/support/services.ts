import { Redis } from "ioredis";
import pg from "pg";

/**
 * Integration tests need Redis and Postgres, but never the real data: they
 * use a database and a Redis db of their own (docs/testing.md, "Your real
 * data is safe").
 *
 *   TEST_DATABASE_URL  default postgres://postgres:postgres@localhost:5432/scraper_test
 *                      (the compose Postgres, a database of its own; its name must end in _test)
 *   TEST_REDIS_URL     default redis://localhost:6379/15
 *                      (the compose Redis, db 15; the app always uses db 0, so db 0 is refused)
 *
 * DATABASE_URL and REDIS_URL (the app's own settings, maybe from a .env) are
 * never read here. The integration project's global setup (integration.global.ts)
 * creates the test database fresh at every run and empties the test Redis db;
 * its setup file points the app's settings at the same test targets, so code
 * that calls loadConfig() lands there too.
 *
 * Locally a service that isn't running skips its tests, with a note; in CI
 * REQUIRE_INTEGRATION=1 makes a missing service a failure instead, so a
 * broken CI setup can't hide behind skipped tests.
 */
export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/scraper_test";
export const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6379/15";
const required = process.env.REQUIRE_INTEGRATION === "1";

/** The database a Postgres URL names. */
export function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
}

/** The Redis db a Redis URL selects (0 when it names none, as ioredis reads it). */
export function redisDb(url: string): number {
  const path = new URL(url).pathname.replace(/^\//, "");
  return path === "" ? 0 : Number(path);
}

/**
 * The guard: refuses (throws) unless both targets are test ones. A database
 * whose name doesn't end in `_test`, or Redis db 0 (where the app, the
 * workers and the CLI keep the queue and the crawls), is the real data.
 */
export function assertTestTargets(databaseUrl = DATABASE_URL, redisUrl = REDIS_URL): void {
  const problems: string[] = [];
  const db = databaseName(databaseUrl);
  if (!db.endsWith("_test")) problems.push(`the database "${db}" doesn't end in _test (TEST_DATABASE_URL)`);
  const index = redisDb(redisUrl);
  if (!Number.isInteger(index) || index <= 0) problems.push(`the Redis URL selects db ${new URL(redisUrl).pathname || "0"}, the real data's db (TEST_REDIS_URL must name a db from 1 to 15, e.g. redis://localhost:6379/15)`);
  if (problems.length > 0) {
    throw new Error(`[integration] refusing to run against the real data: ${problems.join("; ")}`);
  }
}

export async function redisAvailable(): Promise<boolean> {
  const probe = new Redis(REDIS_URL, { lazyConnect: true, connectTimeout: 1000, maxRetriesPerRequest: 0, retryStrategy: () => null });
  probe.on("error", () => {});
  try {
    await probe.connect();
    await probe.ping();
    return true;
  } catch {
    return note("Redis", REDIS_URL);
  } finally {
    probe.disconnect();
  }
}

export async function postgresAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 1000 });
  try {
    await client.connect();
    await client.query("SELECT 1");
    return true;
  } catch {
    return note("Postgres", DATABASE_URL);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * The headless browser (Playwright's Chromium). Locally it is skipped when no
 * browser is installed; CI installs one and REQUIRE_INTEGRATION makes a
 * missing browser a failure.
 */
export async function browserAvailable(): Promise<boolean> {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true });
    await browser.close();
    return true;
  } catch {
    return note("Chromium", "playwright install --only-shell chromium");
  }
}

function note(service: string, url: string): boolean {
  if (required) throw new Error(`${service} is required (REQUIRE_INTEGRATION=1) but not reachable at ${url}`);
  console.warn(`[integration] ${service} not reachable at ${url}: tests skipped (start it with: docker compose up -d db redis)`);
  return false;
}
