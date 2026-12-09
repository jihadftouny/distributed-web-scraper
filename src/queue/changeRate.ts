import type { Redis } from "ioredis";

import { createLogger } from "../shared/logger.js";
import { crawlKeys, recentCrawlIds, loadCrawlInfo } from "./crawlQueue.js";

const log = createLogger("change-rate");

/**
 * How many pages get a new version per crawl (decision C3, Jihad, Dec 9,
 * 2026: "We would need to have the app running for a while to make a
 * decision... I would go manual until proper data is collected on the update
 * consistency of the pages crawled"). Each new version adds its document to
 * the crawl's own set (SADD: a job that runs twice counts once), and the
 * running count is logged; `npm run graph -- change-rate` lists the crawls
 * with pages done and pages changed.
 */

/** Records that a document got a new version in this crawl; returns the crawl's count so far. */
export async function recordNewVersion(redis: Redis, crawlId: string, site: string, documentKey: string, version: number): Promise<number> {
  const key = crawlKeys(crawlId).changed;
  await redis.sadd(key, documentKey);
  const changed = await redis.scard(key);
  log.info("page got a new version", { crawlId, site, documentKey, version, changedThisCrawl: changed });
  return changed;
}

export interface CrawlChangeRate {
  crawlId: string;
  site: string;
  mode: string;
  startedAt: string;
  pagesDone: number;
  pagesChanged: number;
  /** pagesChanged / pagesDone, as a percentage with one decimal; null with no page done. */
  changedPct: number | null;
}

/** The latest crawls with their change rate (pagesChanged counts documents: a Yale subject page can hold many course documents). */
export async function crawlChangeRates(redis: Redis, limit = 50): Promise<CrawlChangeRate[]> {
  const out: CrawlChangeRate[] = [];
  for (const id of await recentCrawlIds(redis, { limit })) {
    const info = await loadCrawlInfo(redis, id);
    if (!info) continue;
    const keys = crawlKeys(id);
    const [done, changed] = await Promise.all([redis.scard(keys.done), redis.scard(keys.changed)]);
    out.push({ crawlId: id, site: info.siteId, mode: info.mode, startedAt: info.startedAt, pagesDone: done, pagesChanged: changed, changedPct: done > 0 ? Math.round((1000 * changed) / done) / 10 : null });
  }
  log.info("change rates read", { crawls: out.length, withChanges: out.filter((c) => c.pagesChanged > 0).length });
  return out;
}
