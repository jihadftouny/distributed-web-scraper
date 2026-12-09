import { createHash, randomBytes } from "node:crypto";

import { Queue, type JobsOptions } from "bullmq";
import type { Redis } from "ioredis";

import { DEFAULT_RETRY_POLICY } from "../crawler/backoff.js";
import { CRAWL_MODES, DEFAULT_CRAWL_MODE, type CrawlMode } from "../crawler/types.js";
import { createLogger } from "../shared/logger.js";

const log = createLogger("queue");

/**
 * The job queue (BullMQ, in Redis). One job = one URL of one crawl; a worker
 * runs crawlOne() on it.
 *
 * Why a queue: the work is shared between separate worker containers, and a
 * job a dead worker was holding goes back to the queue (see the worker's lock
 * settings). Rejected alternatives: RabbitMQ (another server to run, when
 * Redis is already here for the rate limit and the seen-set) and a plain Redis
 * list (we would have to write the locks, retries, delays and dead-letter
 * handling that BullMQ already has).
 */
export const CRAWL_QUEUE = "crawl";

export interface CrawlJobData {
  crawlId: string;
  siteId: string;
  url: string;
  depth: number;
}

/** One crawl: one run over one site, with its limits and its mode. Stored in Redis so every worker sees it. */
export interface CrawlInfo {
  id: string;
  siteId: string;
  maxPages: number;
  maxDepth: number;
  /** ADR-018: every worker reads it for each job of this crawl. */
  mode: CrawlMode;
  startedAt: string;
}

/** A mode read back from Redis. A crawl saved before modes existed has none: it was incremental, like every crawl then. */
export function crawlModeOf(raw: string | undefined): CrawlMode {
  if (raw === undefined || raw === "") return DEFAULT_CRAWL_MODE;
  if ((CRAWL_MODES as readonly string[]).includes(raw)) return raw as CrawlMode;
  log.warn("unknown crawl mode in Redis; treated as incremental", { mode: raw });
  return DEFAULT_CRAWL_MODE;
}

/** The Redis keys of one crawl. */
export function crawlKeys(crawlId: string) {
  return {
    info: `crawl:${crawlId}`,
    /** Every URL admitted into the crawl (the seen-set). Each one has, or had, a job. */
    urls: `crawl:${crawlId}:urls`,
    /** URLs whose job finished. Sets, not counters: adding twice counts once, so a job that runs twice is still counted once. */
    done: `crawl:${crawlId}:done`,
    failed: `crawl:${crawlId}:failed`,
    /** Documents that got a new version in this crawl (decision C3's change-rate data; queue/changeRate.ts). */
    changed: `crawl:${crawlId}:changed`,
  };
}

/**
 * The job's id is derived from the crawl and the URL, so adding the same URL
 * twice to the same crawl gives the same id, and BullMQ keeps only one job.
 * (BullMQ ids may not contain ":", hence the dash and the hash.)
 */
export function jobIdFor(crawlId: string, url: string): string {
  return `${crawlId}-${createHash("sha1").update(url).digest("hex").slice(0, 20)}`;
}

export function newCrawlId(): string {
  return `c${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
}

/**
 * Job defaults. attempts and the "decided" backoff hand retries to the queue:
 * the worker works out each delay with decideRetry() (the same rule the
 * single-process CLI uses) and BullMQ waits it out, without holding a worker.
 * Finished jobs are kept a day, so their ids still block re-adding the same
 * URL while the crawl runs; failed jobs are kept (they are the dead letters, M4).
 */
export const CRAWL_JOB_OPTIONS: JobsOptions = {
  attempts: DEFAULT_RETRY_POLICY.maxAttempts,
  backoff: { type: "decided" },
  removeOnComplete: { age: 24 * 3600 },
  removeOnFail: false,
};

export function createCrawlQueue(connection: Redis): Queue<CrawlJobData> {
  return new Queue<CrawlJobData>(CRAWL_QUEUE, { connection, defaultJobOptions: CRAWL_JOB_OPTIONS });
}

/**
 * The crawls, newest first: two sorted sets of crawl ids scored by start
 * time, one for every crawl and one per site, so "the latest crawl of each
 * site" (the dashboard, ADR-015) is one read, never a scan of every key.
 */
export const crawlIndexKeys = {
  all: "crawls",
  site: (siteId: string) => `crawls:site:${siteId}`,
};

export async function saveCrawlInfo(redis: Redis, info: CrawlInfo): Promise<void> {
  const score = Date.parse(info.startedAt);
  // One MULTI: the crawl and its place in both indexes are written together.
  await redis
    .multi()
    .hset(crawlKeys(info.id).info, { ...info, maxPages: String(info.maxPages), maxDepth: String(info.maxDepth) })
    .zadd(crawlIndexKeys.all, score, info.id)
    .zadd(crawlIndexKeys.site(info.siteId), score, info.id)
    .exec();
  log.info("crawl created", { ...info });
}

/** The most recent crawls, newest first (optionally one site's). Crawls created before the index existed aren't listed. */
export async function recentCrawlIds(redis: Redis, options: { siteId?: string; limit: number }): Promise<string[]> {
  const key = options.siteId ? crawlIndexKeys.site(options.siteId) : crawlIndexKeys.all;
  return redis.zrevrange(key, 0, options.limit - 1);
}

export async function loadCrawlInfo(redis: Redis, crawlId: string): Promise<CrawlInfo | null> {
  const raw = await redis.hgetall(crawlKeys(crawlId).info);
  if (!raw.id || !raw.siteId) return null;
  return { id: raw.id, siteId: raw.siteId, maxPages: Number(raw.maxPages), maxDepth: Number(raw.maxDepth), mode: crawlModeOf(raw.mode), startedAt: raw.startedAt ?? "" };
}

export interface CrawlProgress {
  admitted: number;
  done: number;
  failed: number;
  /** Admitted, neither done nor failed yet: waiting, running, or waiting for a retry. */
  pending: number;
  finished: boolean;
}

/** A crawl is finished when every admitted URL is either done or failed for good. */
export async function crawlProgress(redis: Redis, crawlId: string): Promise<CrawlProgress> {
  const keys = crawlKeys(crawlId);
  const [admitted, done, failed] = await Promise.all([redis.scard(keys.urls), redis.scard(keys.done), redis.scard(keys.failed)]);
  return { admitted, done, failed, pending: Math.max(0, admitted - done - failed), finished: admitted > 0 && done + failed >= admitted };
}

export type UrlResult = "done" | "failed" | "pending";

/**
 * What became of each admitted URL, sorted by URL. A URL in both sets (a
 * job that failed, was sent back from the dead-letter queue and then
 * worked) counts as done.
 */
export function classifyUrls(admitted: string[], done: string[], failed: string[]): Array<{ url: string; result: UrlResult }> {
  const doneSet = new Set(done);
  const failedSet = new Set(failed);
  return [...admitted]
    .sort()
    .map((url) => ({ url, result: doneSet.has(url) ? "done" : failedSet.has(url) ? "failed" : "pending" }));
}

/** Every admitted URL of a crawl with its result (the three sets, read at once). */
export async function crawlUrls(redis: Redis, crawlId: string): Promise<Array<{ url: string; result: UrlResult }>> {
  const keys = crawlKeys(crawlId);
  const [admitted, done, failed] = await Promise.all([redis.smembers(keys.urls), redis.smembers(keys.done), redis.smembers(keys.failed)]);
  return classifyUrls(admitted, done, failed);
}
