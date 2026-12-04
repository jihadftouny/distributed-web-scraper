import type { Queue } from "bullmq";

import { createLogger } from "../shared/logger.js";
import type { CrawlJobData } from "./crawlQueue.js";

const log = createLogger("queue-status");

export interface QueueStatus {
  /** Jobs still to run: waiting for a worker, or waiting out a retry delay. */
  length: number;
  waiting: number;
  /** Retries waiting out their backoff or a Retry-After (ADR-006). */
  delayed: number;
  /** Being worked on right now. */
  active: number;
  /** The dead-letter queue (ADR-006). */
  failed: number;
  /** Kept a day after they finish (CRAWL_JOB_OPTIONS). */
  completed: number;
  workers: {
    /** Worker containers connected to the queue now. */
    count: number;
    /** Their names (each worker names itself after its container's hostname). */
    names: string[];
  };
}

/**
 * Queue length and active workers (the brief's /health; the dashboard,
 * ADR-015), straight from BullMQ. A worker is counted by the Redis connection
 * it waits for jobs on: BullMQ names that connection after the queue and the
 * worker, so the list of Redis clients says which workers are alive. A
 * killed worker drops off as soon as Redis notices its connection is gone.
 */
export async function queueStatus(queue: Queue<CrawlJobData>): Promise<QueueStatus> {
  const [counts, workers] = await Promise.all([
    queue.getJobCounts("waiting", "prioritized", "delayed", "active", "failed", "completed"),
    queue.getWorkers(),
  ]);
  const count = (state: string): number => counts[state] ?? 0;
  // BullMQ puts the queue's name in `name`; the connection's own name is `rawname`.
  const names = workers.map((worker) => workerName(worker.rawname ?? "")).sort();
  const status: QueueStatus = {
    length: count("waiting") + count("prioritized") + count("delayed"),
    waiting: count("waiting") + count("prioritized"),
    delayed: count("delayed"),
    active: count("active"),
    failed: count("failed"),
    completed: count("completed"),
    workers: { count: names.length, names },
  };
  log.debug("queue status", { length: status.length, active: status.active, failed: status.failed, workers: status.workers.count });
  return status;
}

/** "bull:Y3Jhd2w=:w:4f2c9e1a7b3d" → "4f2c9e1a7b3d" (a worker given no name keeps the connection's name). */
export function workerName(connectionName: string): string {
  const marker = connectionName.indexOf(":w:");
  return marker === -1 ? connectionName : connectionName.slice(marker + 3);
}
