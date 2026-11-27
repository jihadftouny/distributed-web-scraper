import { parseArgs } from "node:util";

import { Redis } from "ioredis";

import { admitUrl, crawlOne, newCrawlStats } from "../crawler/crawler.js";
import { MemoryFrontier } from "../crawler/frontier.js";
import { runWithRetries } from "../crawler/retry.js";
import { contextFor, createCrawlServices } from "../crawler/services.js";
import { getSite, SITES } from "../crawler/sites/index.js";
import type { SiteConfig } from "../crawler/types.js";
import { createCrawlQueue, crawlProgress, newCrawlId, saveCrawlInfo, type CrawlInfo } from "../queue/crawlQueue.js";
import { RedisFrontier } from "../queue/redisFrontier.js";
import { loadConfig, type AppConfig } from "../shared/config.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * Starts a crawl.
 *
 *   npm run crawl -- --site aub --max-pages 20 --max-depth 2 [--wait]
 *       Queue mode (default): creates the crawl in Redis and queues its start
 *       URLs; the workers do the rest. --wait prints progress until it ends.
 *
 *   npm run crawl -- --site aub --local [--dry-run]
 *       One process, no workers (M1 style): useful to try a site's settings.
 *
 * The work on each URL is crawlOne() either way.
 */

const log = createLogger("cli");

const USAGE = `Usage: npm run crawl -- --site <${Object.keys(SITES).join("|")}> [--max-pages 20] [--max-depth 2] [--wait] [--timeout-s 1800] | [--local [--dry-run]]`;

interface CliOptions {
  siteId: string;
  maxPages: number;
  maxDepth: number;
  local: boolean;
  dryRun: boolean;
  wait: boolean;
  timeoutS: number;
}

function readOptions(): CliOptions {
  const { values } = parseArgs({
    options: {
      site: { type: "string" },
      "max-pages": { type: "string", default: "20" },
      "max-depth": { type: "string", default: "2" },
      local: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      wait: { type: "boolean", default: false },
      "timeout-s": { type: "string", default: "1800" },
    },
  });
  if (!values.site) throw new Error(`--site is required.\n${USAGE}`);
  if (values["dry-run"] && !values.local) throw new Error(`--dry-run only works with --local (workers always save).\n${USAGE}`);
  return {
    siteId: values.site,
    maxPages: positiveInteger(values["max-pages"], "--max-pages", 1),
    maxDepth: positiveInteger(values["max-depth"], "--max-depth", 0),
    local: values.local,
    dryRun: values["dry-run"],
    wait: values.wait,
    timeoutS: positiveInteger(values["timeout-s"], "--timeout-s", 1),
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
  log.info("crawl starting", { site: site.id, mode: options.local ? "local" : "queue", maxPages: options.maxPages, maxDepth: options.maxDepth, userAgent: config.USER_AGENT });

  if (options.local) await crawlLocally(site, options, config);
  else await crawlThroughQueue(site, options, config);
}

/** Queue mode: create the crawl, queue the start URLs, optionally watch it finish. */
async function crawlThroughQueue(site: SiteConfig, options: CliOptions, config: AppConfig): Promise<void> {
  const services = await createCrawlServices(config);
  const queueConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const queue = createCrawlQueue(queueConnection);
  try {
    const crawl: CrawlInfo = { id: newCrawlId(), siteId: site.id, maxPages: options.maxPages, maxDepth: options.maxDepth, startedAt: new Date().toISOString() };
    await saveCrawlInfo(services.redis, crawl);
    const ctx = contextFor(services, site, new RedisFrontier(services.redis, queue, crawl), newCrawlStats());
    let queued = 0;
    for (const startUrl of site.startUrls) {
      const url = await admitUrl(startUrl, ctx);
      if (url === null) log.warn("start URL refused (see the line above for why)", { startUrl });
      else if (await ctx.frontier.addIfNew(url, 0)) queued++;
    }
    log.info("crawl queued", { crawlId: crawl.id, startUrls: queued });
    console.log(`crawl id: ${crawl.id}`);
    if (options.wait) await watch(services.redis, crawl.id, options.timeoutS);
  } finally {
    await queue.close();
    queueConnection.disconnect();
    await services.close();
  }
}

/** Prints progress every 2 s until every admitted URL is done or failed. */
async function watch(redis: Redis, crawlId: string, timeoutS: number): Promise<void> {
  const startedAt = Date.now();
  let last = "";
  for (;;) {
    const p = await crawlProgress(redis, crawlId);
    const line = `admitted=${p.admitted} done=${p.done} failed=${p.failed}`;
    if (line !== last) log.info("progress", { crawlId, admitted: p.admitted, done: p.done, failed: p.failed });
    last = line;
    if (p.finished) {
      const seconds = (Date.now() - startedAt) / 1000;
      log.info("crawl finished", { crawlId, seconds: Math.round(seconds), pagesPerMinute: Math.round(((p.done + p.failed) / seconds) * 60), ...p });
      return;
    }
    if (Date.now() - startedAt > timeoutS * 1000) {
      log.warn("stopped watching (timeout); the workers carry on", { crawlId, timeoutS, ...p });
      process.exitCode = 2;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

/** --local: one process does everything, like M1, with M2's retries. */
async function crawlLocally(site: SiteConfig, options: CliOptions, config: AppConfig): Promise<void> {
  const services = await createCrawlServices(config, { dryRun: options.dryRun });
  const frontier = new MemoryFrontier({ maxPages: options.maxPages, maxDepth: options.maxDepth });
  const ctx = contextFor(services, site, frontier, newCrawlStats());
  const startedAt = Date.now();
  let retries = 0;
  try {
    for (const startUrl of site.startUrls) {
      const url = await admitUrl(startUrl, ctx);
      if (url === null) log.warn("start URL refused (see the line above for why)", { startUrl });
      else await frontier.addIfNew(url, 0);
    }
    for (let entry = await frontier.next(); entry !== null; entry = await frontier.next()) {
      const current = entry;
      const outcome = await runWithRetries(current.url, () => crawlOne(current, ctx), ctx.retryPolicy);
      retries += outcome.attempts - 1;
      if (!outcome.ok) {
        ctx.stats.failed++;
        log.error("page failed", { url: current.url, attempts: outcome.attempts, reason: outcome.reason });
      }
    }
  } finally {
    await services.close();
  }
  log.info("crawl finished", { site: site.id, seconds: Math.round((Date.now() - startedAt) / 1000), retries, ...ctx.stats, ...frontier.stats() });
}

main().catch((error: unknown) => {
  log.error("crawl stopped with an error", { error });
  process.exitCode = 1;
});
