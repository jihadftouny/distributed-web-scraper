import { randomUUID } from "node:crypto";

import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";

import { deleteCrawlKeys } from "../../test/support/cleanup.js";
import { REDIS_URL, redisAvailable } from "../../test/support/services.js";
import { crawlKeys, jobIdFor, type CrawlInfo, type CrawlJobData } from "./crawlQueue.js";
import { RedisFrontier } from "./redisFrontier.js";

/**
 * The shared frontier against real Redis and a real BullMQ queue (a queue of
 * its own per test run, removed afterwards).
 */
const available = await redisAvailable();
const connections: Redis[] = [];
const queues: Queue<CrawlJobData>[] = [];
const crawlIds: string[] = [];

function connection(): Redis {
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  connections.push(redis);
  return redis;
}

function setup(maxPages = 10): { crawl: CrawlInfo; queue: Queue<CrawlJobData>; frontier: (recovering?: boolean) => RedisFrontier } {
  const crawl: CrawlInfo = { id: `t${randomUUID().slice(0, 8)}`, siteId: "testsite", maxPages, maxDepth: 2, mode: "incremental", startedAt: new Date().toISOString() };
  const queue = new Queue<CrawlJobData>(`test-frontier-${crawl.id}`, { connection: connection() });
  queues.push(queue);
  crawlIds.push(crawl.id);
  return { crawl, queue, frontier: (recovering = false) => new RedisFrontier(connection(), queue, crawl, { recovering }) };
}

afterAll(async () => {
  for (const q of queues) {
    await q.obliterate({ force: true });
    await q.close();
  }
  // The crawls' seen-sets and counters (the queues above held only their jobs).
  if (connections[0]) for (const id of crawlIds) await deleteCrawlKeys(connections[0], id, "testsite");
  for (const c of connections) c.disconnect();
});

describe.skipIf(!available)("RedisFrontier (real Redis and BullMQ)", () => {
  it("two workers find the same link at the same moment: exactly one queues it", async () => {
    const { queue, frontier } = setup();
    const workers = Array.from({ length: 6 }, () => frontier());
    const answers = await Promise.all(workers.map((f) => f.addIfNew("http://t.test/page/1", 1)));
    expect(answers.filter(Boolean)).toHaveLength(1);
    expect(await queue.getJobCountByTypes("waiting")).toBe(1);
  });

  it("stops admitting at the page budget, across workers", async () => {
    const { crawl, frontier } = setup(3);
    const [a, b] = [frontier(), frontier()];
    const answers = await Promise.all(["1", "2", "3", "4", "5"].map((n, i) => (i % 2 ? a : b).addIfNew(`http://t.test/page/${n}`, 1)));
    expect(answers.filter(Boolean)).toHaveLength(3);
    expect(await connection().scard(crawlKeys(crawl.id).urls)).toBe(3);
  });

  it("refuses URLs deeper than the crawl's max depth", async () => {
    const { frontier } = setup();
    expect(await frontier().addIfNew("http://t.test/deep", 3)).toBe(false);
  });

  it("a restarted job puts back a link whose job was never added (worker died in between)", async () => {
    const { crawl, queue, frontier } = setup();
    const url = "http://t.test/page/7";
    expect(await frontier().addIfNew(url, 1)).toBe(true);
    // Simulate the gap: the URL is in the seen-set, but its job is gone.
    await queue.remove(jobIdFor(crawl.id, url));
    expect(await queue.getJob(jobIdFor(crawl.id, url))).toBeUndefined();

    // A normal run sees "already seen" and queues nothing: the link would be lost.
    expect(await frontier(false).addIfNew(url, 1)).toBe(false);
    expect(await queue.getJob(jobIdFor(crawl.id, url))).toBeUndefined();

    // The restarted run (recovering) adds it again.
    expect(await frontier(true).addIfNew(url, 1)).toBe(false);
    expect((await queue.getJob(jobIdFor(crawl.id, url)))?.data.url).toBe(url);
  });

  it("re-adding an existing job is ignored by the queue (same id), so recovery never duplicates", async () => {
    const { queue, frontier } = setup();
    await frontier().addIfNew("http://t.test/page/8", 1);
    await frontier(true).addIfNew("http://t.test/page/8", 1);
    await frontier(true).addIfNew("http://t.test/page/8", 1);
    expect(await queue.getJobCountByTypes("waiting")).toBe(1);
  });
});
