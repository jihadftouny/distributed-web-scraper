import { Job, type Queue } from "bullmq";
import type { Redis } from "ioredis";

import { createLogger } from "../shared/logger.js";
import { crawlKeys, type CrawlJobData } from "./crawlQueue.js";

const log = createLogger("dlq");

/**
 * The dead-letter queue: jobs that failed for good (out of attempts, or not
 * retryable). They are BullMQ's failed jobs, kept on purpose
 * (removeOnFail: false), so each one still has its URL, its last error and its
 * attempt count, and can be sent back to the queue.
 *
 * Rejected: a separate dead-letter queue or table that failed jobs are copied
 * into. BullMQ already keeps exactly that record, and retrying the same job
 * keeps its id, so it can never become a second copy of the URL.
 */
export interface DeadLetter {
  jobId: string;
  crawlId: string;
  siteId: string;
  url: string;
  lastError: string;
  attempts: number;
  failedAt: string | null;
}

function toDeadLetter(job: Job<CrawlJobData>): DeadLetter {
  return {
    jobId: job.id ?? "",
    crawlId: job.data.crawlId,
    siteId: job.data.siteId,
    url: job.data.url,
    lastError: job.failedReason,
    attempts: job.attemptsMade,
    failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
  };
}

/** Every dead letter, newest first; optionally only one crawl's. */
export async function listDeadLetters(queue: Queue<CrawlJobData>, crawlId?: string): Promise<DeadLetter[]> {
  const jobs = await queue.getFailed(0, -1);
  return jobs
    .filter((job) => crawlId === undefined || job.data.crawlId === crawlId)
    .map(toDeadLetter)
    .sort((a, b) => (b.failedAt ?? "").localeCompare(a.failedAt ?? ""));
}

/**
 * An admin sends a dead letter back to the queue. Its attempt counts start
 * from zero again: whoever retries it expects a full set of tries (the site is
 * back, a setting was fixed). Rejected: keeping the counts, which would leave
 * the job with no retries at all. Its URL leaves the crawl's failed set, so the
 * crawl shows it as pending again until it ends.
 */
export async function retryDeadLetter(queue: Queue<CrawlJobData>, redis: Redis, jobId: string): Promise<DeadLetter | null> {
  const job = await Job.fromId<CrawlJobData>(queue, jobId);
  if (!job) {
    log.warn("no such job", { jobId });
    return null;
  }
  if (!(await job.isFailed())) {
    log.warn("not in the dead-letter queue (it hasn't failed)", { jobId, state: await job.getState() });
    return null;
  }
  const letter = toDeadLetter(job);
  await redis.srem(crawlKeys(job.data.crawlId).failed, job.data.url);
  await job.retry("failed", { resetAttemptsMade: true, resetAttemptsStarted: true });
  log.info("dead letter sent back to the queue", { jobId, url: letter.url, previousAttempts: letter.attempts, lastError: letter.lastError });
  return letter;
}
