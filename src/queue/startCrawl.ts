import type { Queue } from "bullmq";

import { admitUrl, newCrawlStats } from "../crawler/crawler.js";
import { contextFor, type CrawlServices } from "../crawler/services.js";
import type { SiteConfig } from "../crawler/types.js";
import { createLogger } from "../shared/logger.js";
import { newCrawlId, saveCrawlInfo, type CrawlInfo, type CrawlJobData } from "./crawlQueue.js";
import { RedisFrontier } from "./redisFrontier.js";

const log = createLogger("start-crawl");

export interface CrawlLimits {
  maxPages: number;
  maxDepth: number;
}

export interface StartedCrawl {
  crawl: CrawlInfo;
  /** Start URLs that became jobs. */
  queued: number;
  /** Start URLs refused by the gate every URL passes (normalization, scope, robots.txt). */
  refused: string[];
}

/**
 * Creates a crawl in Redis and queues its start URLs; the workers do the
 * rest. `npm run crawl` and the API's POST /crawls both call this, so a crawl
 * starts the same way from either.
 *
 * Each start URL passes the same gate as every link the crawl finds
 * (admitUrl: normalized, in scope, allowed by robots.txt) and is admitted
 * through the shared frontier, so it counts toward the crawl's page limit.
 */
export async function startCrawl(services: CrawlServices, queue: Queue<CrawlJobData>, site: SiteConfig, limits: CrawlLimits): Promise<StartedCrawl> {
  const crawl: CrawlInfo = { id: newCrawlId(), siteId: site.id, maxPages: limits.maxPages, maxDepth: limits.maxDepth, startedAt: new Date().toISOString() };
  await saveCrawlInfo(services.redis, crawl);
  const ctx = contextFor(services, site, new RedisFrontier(services.redis, queue, crawl), newCrawlStats());
  let queued = 0;
  const refused: string[] = [];
  for (const startUrl of site.startUrls) {
    const url = await admitUrl(startUrl, ctx);
    if (url === null) {
      refused.push(startUrl);
      log.warn("start URL refused (normalization, scope or robots.txt: LOG_LEVEL=debug says which)", { crawlId: crawl.id, startUrl });
    } else if (await ctx.frontier.addIfNew(url, 0)) {
      queued++;
    }
  }
  log.info("crawl queued", { crawlId: crawl.id, site: site.id, startUrls: queued, refused: refused.length });
  return { crawl, queued, refused };
}
