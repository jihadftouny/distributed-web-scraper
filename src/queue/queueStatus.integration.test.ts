import { randomUUID } from "node:crypto";

import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";

import { REDIS_URL, redisAvailable } from "../../test/support/services.js";
import type { CrawlJobData } from "./crawlQueue.js";
import { queueStatus } from "./queueStatus.js";

/** Queue length and active workers against real Redis and BullMQ, on a queue of its own. */
const available = await redisAvailable();
const redis = available ? new Redis(REDIS_URL, { maxRetriesPerRequest: null }) : undefined;
const cleanup: Array<() => Promise<void>> = [];

afterAll(async () => {
  for (const fn of cleanup.reverse()) await fn();
  redis?.disconnect();
});

describe.skipIf(!available)("queueStatus (real Redis and BullMQ)", () => {
  it("counts the jobs still to run and the workers connected, by name", async () => {
    const name = `test-status-${randomUUID().slice(0, 8)}`;
    const queue = new Queue<CrawlJobData>(name, { connection: redis! });
    cleanup.push(async () => {
      await queue.obliterate({ force: true });
      await queue.close();
    });
    const data = (url: string): CrawlJobData => ({ crawlId: "x", siteId: "testsite", url, depth: 0 });
    await queue.add("page", data("http://t.test/a"));
    await queue.add("page", data("http://t.test/b"));
    await queue.add("page", data("http://t.test/c"), { delay: 60_000 }); // a retry waiting out its backoff

    expect(await queueStatus(queue)).toEqual({
      length: 3,
      waiting: 2,
      delayed: 1,
      active: 0,
      failed: 0,
      completed: 0,
      workers: { count: 0, names: [] },
    });

    const workerId = `w-${randomUUID().slice(0, 8)}`;
    const worker = new Worker<CrawlJobData>(name, async () => {}, { connection: new Redis(REDIS_URL, { maxRetriesPerRequest: null }), name: workerId });
    cleanup.push(() => worker.close());
    // The worker's connection is named once it connects; give it a moment.
    let status = await queueStatus(queue);
    for (let i = 0; i < 20 && status.workers.count === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      status = await queueStatus(queue);
    }
    expect(status.workers).toEqual({ count: 1, names: [workerId] });
  });
});
