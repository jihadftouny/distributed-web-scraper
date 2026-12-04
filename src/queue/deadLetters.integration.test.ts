import { randomUUID } from "node:crypto";

import { Queue, QueueEvents, UnrecoverableError, Worker } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";

import { deleteCrawlKeys } from "../../test/support/cleanup.js";
import { REDIS_URL, redisAvailable } from "../../test/support/services.js";
import { CRAWL_JOB_OPTIONS, crawlKeys, jobIdFor, type CrawlJobData } from "./crawlQueue.js";
import { deadLettersOf, listDeadLetters, retryDeadLetter } from "./deadLetters.js";

/** The dead-letter queue against real Redis and BullMQ, on a queue of its own. */
const available = await redisAvailable();
const redis = available ? new Redis(REDIS_URL, { maxRetriesPerRequest: null }) : undefined;
const cleanup: Array<() => Promise<void>> = [];

afterAll(async () => {
  for (const fn of cleanup.reverse()) await fn();
  redis?.disconnect();
});

describe.skipIf(!available)("dead-letter queue (real Redis and BullMQ)", () => {
  it("keeps a job that failed for good with its URL, last error and attempts; an admin retry runs it again", async () => {
    const name = `test-dlq-${randomUUID().slice(0, 8)}`;
    const queue = new Queue<CrawlJobData>(name, { connection: redis!, defaultJobOptions: CRAWL_JOB_OPTIONS });
    const events = new QueueEvents(name, { connection: new Redis(REDIS_URL, { maxRetriesPerRequest: null }) });
    cleanup.push(async () => {
      await queue.obliterate({ force: true });
      await queue.close();
      await events.close();
    });
    await events.waitUntilReady();

    let runs = 0;
    const worker = new Worker<CrawlJobData>(
      name,
      async () => {
        runs++;
        if (runs === 1) throw new UnrecoverableError("HTTP 500; gave up after 4 attempts");
      },
      { connection: new Redis(REDIS_URL, { maxRetriesPerRequest: null }) },
    );
    cleanup.push(() => worker.close());

    const crawlId = `t${randomUUID().slice(0, 8)}`;
    cleanup.push(() => deleteCrawlKeys(redis!, crawlId));
    const url = "http://t.test/always-fails";
    const jobId = jobIdFor(crawlId, url);
    await redis!.sadd(crawlKeys(crawlId).failed, url);
    const job = await queue.add("page", { crawlId, siteId: "testsite", url, depth: 0 }, { jobId });
    await job.waitUntilFinished(events).catch(() => undefined);

    const letters = await listDeadLetters(queue, crawlId);
    expect(letters).toHaveLength(1);
    expect(letters[0]).toMatchObject({ jobId, url, crawlId, lastError: "HTTP 500; gave up after 4 attempts", attempts: 1 });
    // By URL, as the crawl's failed set names it (the dashboard's errors, ADR-015); a URL with no failed job is left out.
    const byUrl = await deadLettersOf(queue, crawlId, [url, "http://t.test/never-queued"]);
    expect([...byUrl.keys()]).toEqual([url]);
    expect(byUrl.get(url)).toMatchObject({ jobId, lastError: "HTTP 500; gave up after 4 attempts" });

    expect(await retryDeadLetter(queue, redis!, jobId)).toMatchObject({ outcome: "retried", letter: { jobId, url } });
    expect(await redis!.sismember(crawlKeys(crawlId).failed, url)).toBe(0);
    const retried = await queue.getJob(jobId);
    await retried!.waitUntilFinished(events);
    expect(await retried!.getState()).toBe("completed");
    expect(runs).toBe(2);
    expect(await listDeadLetters(queue, crawlId)).toHaveLength(0);
    expect((await deadLettersOf(queue, crawlId, [url])).size).toBe(0);
  });

  it("retrying a job that isn't in the dead-letter queue does nothing", async () => {
    const queue = new Queue<CrawlJobData>(`test-dlq-${randomUUID().slice(0, 8)}`, { connection: redis! });
    cleanup.push(async () => {
      await queue.obliterate({ force: true });
      await queue.close();
    });
    await queue.add("page", { crawlId: "x", siteId: "testsite", url: "http://t.test/a", depth: 0 }, { jobId: "x-waiting" });
    expect(await retryDeadLetter(queue, redis!, "x-waiting")).toEqual({ outcome: "not-failed", state: "waiting" });
    expect(await retryDeadLetter(queue, redis!, "x-missing")).toEqual({ outcome: "not-found" });
  });
});
