import { Redis } from "ioredis";

import type { AppConfig } from "../shared/config.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { DEFAULT_RETRY_POLICY } from "./backoff.js";
import type { CrawlContext, CrawlStats } from "./crawler.js";
import { DryRunDocumentStore, PgDocumentStore, type DocumentStore } from "./documentStore.js";
import { BrowserRenderer, httpGetText } from "./fetcher.js";
import type { Frontier } from "./frontier.js";
import { RedisTokenBucket, type RateLimiter } from "./ratelimit.js";
import { RobotsCache } from "./robots.js";
import { DryRunPageStore, PgPageStore, type PageStore } from "./store.js";
import { DEFAULT_CRAWL_MODE, type CrawlMode, type SiteConfig } from "./types.js";

const log = createLogger("services");

/**
 * The long-lived pieces one process needs to crawl: Redis (rate limit), the
 * headless browser, the page store, a robots.txt cache per site. Created once
 * per process and shared by every page it crawls; the CLI, the worker and the
 * API all build them here, so they can't drift apart.
 */
export interface CrawlServices {
  config: AppConfig;
  redis: Redis;
  /** Postgres, migrations applied; null in a dry run. The API reads documents through it. */
  pool: Pool | null;
  limiter: RateLimiter;
  renderer: BrowserRenderer;
  store: PageStore;
  documents: DocumentStore;
  robotsFor(site: SiteConfig): RobotsCache;
  close(): Promise<void>;
}

export async function createCrawlServices(config: AppConfig, options: { dryRun?: boolean } = {}): Promise<CrawlServices> {
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
  const limiter = new RedisTokenBucket(redis);
  const renderer = new BrowserRenderer(config.USER_AGENT);

  let pool: Pool | undefined;
  let store: PageStore;
  let documents: DocumentStore;
  if (options.dryRun) {
    store = new DryRunPageStore();
    documents = new DryRunDocumentStore();
  } else {
    pool = createPool(config.DATABASE_URL);
    await runMigrations(pool);
    store = new PgPageStore(pool);
    documents = new PgDocumentStore(pool);
  }

  const robotsBySite = new Map<string, RobotsCache>();
  const robotsFor = (site: SiteConfig): RobotsCache => {
    let cache = robotsBySite.get(site.id);
    if (!cache) {
      cache = new RobotsCache({
        userAgent: config.USER_AGENT,
        timeoutMs: site.fetchTimeoutMs,
        httpGet: httpGetText,
        // robots.txt is a request to the site too, so it waits its turn like a page.
        beforeRequest: async (url) => {
          await limiter.waitTurn(new URL(url).host, site.minIntervalMs);
        },
      });
      robotsBySite.set(site.id, cache);
    }
    return cache;
  };

  log.info("ready", { dryRun: options.dryRun ?? false });
  return {
    config,
    redis,
    pool: pool ?? null,
    limiter,
    renderer,
    store,
    documents,
    robotsFor,
    close: async () => {
      await renderer.close();
      await pool?.end();
      redis.disconnect();
      log.info("closed");
    },
  };
}

/** Everything crawlOne() needs for one site, from the shared services and this crawl's frontier and mode (ADR-018). */
export function contextFor(services: CrawlServices, site: SiteConfig, frontier: Frontier, stats: CrawlStats, mode: CrawlMode = DEFAULT_CRAWL_MODE): CrawlContext {
  return {
    site,
    mode,
    userAgent: services.config.USER_AGENT,
    frontier,
    robots: services.robotsFor(site),
    limiter: services.limiter,
    retryPolicy: DEFAULT_RETRY_POLICY,
    renderer: services.renderer,
    store: services.store,
    documents: services.documents,
    stats,
  };
}
