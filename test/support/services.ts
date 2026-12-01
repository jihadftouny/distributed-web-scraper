import { Redis } from "ioredis";
import pg from "pg";

/**
 * Integration tests need the compose services (Redis, Postgres). Locally they
 * are skipped when the service isn't running, with a note; in CI
 * REQUIRE_INTEGRATION=1 makes a missing service a failure instead, so a
 * broken CI setup can't hide behind skipped tests.
 */
export const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
export const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/scraper";
const required = process.env.REQUIRE_INTEGRATION === "1";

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
  console.warn(`[integration] ${service} not reachable at ${url}: tests skipped (start it with: docker compose up -d)`);
  return false;
}
