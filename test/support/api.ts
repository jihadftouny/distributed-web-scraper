import { randomUUID } from "node:crypto";

import { Queue } from "bullmq";
import type { Express } from "express";
import { Redis } from "ioredis";

import { createApp } from "../../src/api/app.js";
import { createAccounts, signToken, type Role } from "../../src/api/auth.js";
import { DEFAULT_CRAWL_MODE, type SiteConfig } from "../../src/crawler/types.js";
import { CRAWL_JOB_OPTIONS, crawlIndexKeys, crawlKeys, newCrawlId, saveCrawlInfo, type CrawlJobData } from "../../src/queue/crawlQueue.js";
import type { CrawlLimits, StartCrawlOptions } from "../../src/queue/startCrawl.js";
import { createPool, runMigrations, type Pool } from "../../src/shared/db.js";
import { DATABASE_URL, REDIS_URL } from "./services.js";

/**
 * The API as the route tests see it: the real Express app on real Postgres
 * and Redis, with a queue of its own, test accounts, and a crawl starter
 * that only records the crawl (the real startCrawl() has its own test).
 * Whatever a test writes under its own site, or as a crawl, is deleted by
 * close().
 */
export const TEST_SECRET = "route-test-secret-0123456789abcdef";
export const PASSWORDS = { admin: "admin-test-password", viewer: "viewer-test-password" } as const;

export interface TestApi {
  app: Express;
  pool: Pool;
  redis: Redis;
  queue: Queue<CrawlJobData>;
  /** A valid token for the test account with this role. */
  token(role: Role): string;
  /** What POST /crawls asked the crawl starter for. */
  started: Array<{ siteId: string; limits: CrawlLimits; options: StartCrawlOptions }>;
  /** A site id of its own, so a test's rows never mix with real ones; close() deletes them. */
  newSite(): string;
  /** Crawls a test wrote itself, for close() to delete. */
  trackCrawl(crawlId: string, siteId: string): void;
  close(): Promise<void>;
}

export async function createTestApi(): Promise<TestApi> {
  const pool = createPool(DATABASE_URL);
  await runMigrations(pool);
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue<CrawlJobData>(`test-api-${randomUUID().slice(0, 8)}`, { connection: redis, defaultJobOptions: CRAWL_JOB_OPTIONS });
  const accounts = await createAccounts(
    [
      { username: "admin", password: PASSWORDS.admin, role: "admin" },
      { username: "viewer", password: PASSWORDS.viewer, role: "viewer" },
    ],
    4,
  );
  const sites: string[] = [];
  const crawls: Array<{ crawlId: string; siteId: string }> = [];
  const started: TestApi["started"] = [];

  const app = createApp({
    pool,
    redis,
    queue,
    accounts,
    jwtSecret: TEST_SECRET,
    cookieSecure: false,
    startCrawl: async (site: SiteConfig, limits: CrawlLimits, options: StartCrawlOptions) => {
      started.push({ siteId: site.id, limits, options });
      const crawl = { id: newCrawlId(), siteId: site.id, ...limits, mode: options.mode ?? DEFAULT_CRAWL_MODE, startedAt: new Date().toISOString() };
      await saveCrawlInfo(redis, crawl);
      crawls.push({ crawlId: crawl.id, siteId: site.id });
      return { crawl, queued: site.startUrls.length, refused: [] };
    },
  });

  return {
    app,
    pool,
    redis,
    queue,
    started,
    token: (role) => signToken({ username: role, role }, TEST_SECRET).token,
    newSite: () => {
      const site = `test-${randomUUID().slice(0, 8)}`;
      sites.push(site);
      return site;
    },
    trackCrawl: (crawlId, siteId) => crawls.push({ crawlId, siteId }),
    close: async () => {
      for (const site of sites) {
        await pool.query("DELETE FROM links WHERE version_id IN (SELECT id FROM versions WHERE site = $1)", [site]);
        await pool.query("DELETE FROM blocks WHERE version_id IN (SELECT id FROM versions WHERE site = $1)", [site]);
        await pool.query("DELETE FROM versions WHERE site = $1", [site]);
        await pool.query("DELETE FROM pages_raw WHERE site = $1", [site]);
      }
      for (const { crawlId, siteId } of crawls) {
        const keys = crawlKeys(crawlId);
        await redis.del(keys.info, keys.urls, keys.done, keys.failed);
        await redis.zrem(crawlIndexKeys.all, crawlId);
        await redis.zrem(crawlIndexKeys.site(siteId), crawlId);
      }
      await queue.obliterate({ force: true });
      await queue.close();
      await pool.end();
      redis.disconnect();
    },
  };
}
