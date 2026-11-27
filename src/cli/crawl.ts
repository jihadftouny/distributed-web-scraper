import { parseArgs } from "node:util";

import { Redis } from "ioredis";

import { DEFAULT_RETRY_POLICY } from "../crawler/backoff.js";
import { BrowserRenderer, httpGetText } from "../crawler/fetcher.js";
import { admitUrl, crawlOne, newCrawlStats, type CrawlContext } from "../crawler/crawler.js";
import { MemoryFrontier } from "../crawler/frontier.js";
import { RedisTokenBucket } from "../crawler/ratelimit.js";
import { runWithRetries } from "../crawler/retry.js";
import { RobotsCache } from "../crawler/robots.js";
import { getSite, SITES } from "../crawler/sites/index.js";
import { DryRunPageStore, PgPageStore, type PageStore } from "../crawler/store.js";
import { loadConfig } from "../shared/config.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * The command that runs one crawl, in a single process (M1).
 *
 *   npm run crawl -- --site aub --max-pages 20 --max-depth 2
 *
 * It only connects the pieces; the work on each URL is crawlOne() in
 * src/crawler/crawler.ts, which the M3 queue worker will reuse as it is.
 */

const log = createLogger("cli");

const USAGE = `Usage: npm run crawl -- --site <${Object.keys(SITES).join("|")}> [--max-pages 20] [--max-depth 2] [--dry-run]`;

interface CliOptions {
  siteId: string;
  maxPages: number;
  maxDepth: number;
  dryRun: boolean;
}

function readOptions(): CliOptions {
  const { values } = parseArgs({
    options: {
      site: { type: "string" },
      "max-pages": { type: "string", default: "20" },
      "max-depth": { type: "string", default: "2" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  if (!values.site) throw new Error(`--site is required.\n${USAGE}`);
  return {
    siteId: values.site,
    maxPages: positiveInteger(values["max-pages"], "--max-pages", 1),
    maxDepth: positiveInteger(values["max-depth"], "--max-depth", 0),
    dryRun: values["dry-run"],
  };
}

function positiveInteger(raw: string, name: string, min: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`${name} must be a whole number of at least ${min} (got "${raw}").\n${USAGE}`);
  return value;
}

async function main(): Promise<void> {
  const options = readOptions();
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);

  const site = getSite(options.siteId);
  if (!site) throw new Error(`Unknown site "${options.siteId}".\n${USAGE}`);
  log.info("crawl starting", { site: site.id, maxPages: options.maxPages, maxDepth: options.maxDepth, dryRun: options.dryRun, render: site.render, userAgent: config.USER_AGENT });

  let pool: Pool | undefined;
  let store: PageStore;
  if (options.dryRun) {
    store = new DryRunPageStore();
  } else {
    pool = createPool(config.DATABASE_URL);
    await runMigrations(pool);
    store = new PgPageStore(pool);
  }

  // The rate limit lives in Redis even for one process, so a CLI crawl and
  // running workers (M3) share one bucket per site and never add up.
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
  const limiter = new RedisTokenBucket(redis);
  const renderer = new BrowserRenderer(config.USER_AGENT);
  const frontier = new MemoryFrontier({ maxPages: options.maxPages, maxDepth: options.maxDepth });
  const ctx: CrawlContext = {
    site,
    userAgent: config.USER_AGENT,
    frontier,
    robots: new RobotsCache({
      userAgent: config.USER_AGENT,
      timeoutMs: site.fetchTimeoutMs,
      httpGet: httpGetText,
      // robots.txt is a request to the site too, so it waits its turn like a page.
      beforeRequest: async (url) => {
        await limiter.waitTurn(new URL(url).host, site.minIntervalMs);
      },
    }),
    limiter,
    retryPolicy: DEFAULT_RETRY_POLICY,
    renderer,
    store,
    stats: newCrawlStats(),
  };

  const startedAt = Date.now();
  let retries = 0;
  try {
    for (const startUrl of site.startUrls) {
      const url = await admitUrl(startUrl, ctx);
      if (url === null) log.warn("start URL refused (see the line above for why)", { startUrl });
      else await ctx.frontier.addIfNew(url, 0);
    }
    for (let entry = await ctx.frontier.next(); entry !== null; entry = await ctx.frontier.next()) {
      const current = entry;
      const outcome = await runWithRetries(current.url, () => crawlOne(current, ctx), ctx.retryPolicy);
      retries += outcome.attempts - 1;
      if (!outcome.ok) {
        // M4 sends these to the dead-letter queue; for now they are counted and logged.
        ctx.stats.failed++;
        log.error("page failed", { url: current.url, attempts: outcome.attempts, reason: outcome.reason });
      }
    }
  } finally {
    await renderer.close();
    await pool?.end();
    redis.disconnect();
  }

  log.info("crawl finished", {
    site: site.id,
    seconds: Math.round((Date.now() - startedAt) / 1000),
    retries,
    ...ctx.stats,
    ...frontier.stats(),
  });
}

main().catch((error: unknown) => {
  log.error("crawl stopped with an error", { error });
  process.exitCode = 1;
});
