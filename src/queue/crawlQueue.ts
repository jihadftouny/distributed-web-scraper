import { createHash, randomBytes } from "node:crypto";

import { Queue, type JobsOptions } from "bullmq";
import type { Redis } from "ioredis";

import { DEFAULT_RETRY_POLICY } from "../crawler/backoff.js";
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

/** One crawl: one run over one site, with its limits. Stored in Redis so every worker sees it. */
export interface CrawlInfo {
  id: string;
  siteId: string;
  maxPages: number;
  maxDepth: number;
  startedAt: string;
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

export async function saveCrawlInfo(redis: Redis, info: CrawlInfo): Promise<void> {
  await redis.hset(crawlKeys(info.id).info, { ...info, maxPages: String(info.maxPages), maxDepth: String(info.maxDepth) });
  log.info("crawl created", { ...info });
}

export async function loadCrawlInfo(redis: Redis, crawlId: string): Promise<CrawlInfo | null> {
  const raw = await redis.hgetall(crawlKeys(crawlId).info);
  if (!raw.id || !raw.siteId) return null;
  return { id: raw.id, siteId: raw.siteId, maxPages: Number(raw.maxPages), maxDepth: Number(raw.maxDepth), startedAt: raw.startedAt ?? "" };
}

export interface CrawlProgress {
  admitted: number;
  done: number;
  failed: number;
  finished: boolean;
}

/** A crawl is finished when every admitted URL is either done or failed for good. */
export async function crawlProgress(redis: Redis, crawlId: string): Promise<CrawlProgress> {
  const keys = crawlKeys(crawlId);
  const [admitted, done, failed] = await Promise.all([redis.scard(keys.urls), redis.scard(keys.done), redis.scard(keys.failed)]);
  return { admitted, done, failed, finished: admitted > 0 && done + failed >= admitted };
}
