import { randomUUID } from "node:crypto";

import { QueueEvents, UnrecoverableError, Worker } from "bullmq";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTestApi, type TestApi } from "../../test/support/api.js";
import { postgresAvailable, REDIS_URL, redisAvailable } from "../../test/support/services.js";
import { crawlKeys, jobIdFor, newCrawlId, saveCrawlInfo, type CrawlJobData } from "../queue/crawlQueue.js";

/**
 * Crawls, the dead-letter queue and /health over HTTP (ADR-014, ADR-015),
 * on the test API's own queue. Crawls are written straight into Redis the way
 * the workers leave them (the admitted, done and failed sets); a failed URL
 * gets a real failed job from a real worker, so its reason comes from BullMQ.
 */
const available = (await redisAvailable()) && (await postgresAvailable());
let api: TestApi;
let events: QueueEvents;
let worker: Worker<CrawlJobData>;
const workerName = `test-${randomUUID().slice(0, 8)}`;
/** URLs the worker fails once (then lets through, like a site that came back). */
const failOnce = new Set<string>();

beforeAll(async () => {
  if (!available) return;
  api = await createTestApi();
  events = new QueueEvents(api.queue.name, { connection: new Redis(REDIS_URL, { maxRetriesPerRequest: null }) });
  await events.waitUntilReady();
  // Fails for good every URL ending in /failed, and each URL in failOnce the first time.
  worker = new Worker<CrawlJobData>(
    api.queue.name,
    async (job) => {
      if (job.data.url.endsWith("/failed")) throw new UnrecoverableError("HTTP 500; gave up after 4 attempts");
      if (failOnce.delete(job.data.url)) throw new UnrecoverableError("HTTP 503; gave up after 4 attempts");
    },
    { connection: new Redis(REDIS_URL, { maxRetriesPerRequest: null }), name: workerName },
  );
});

afterAll(async () => {
  await worker?.close();
  await events?.close();
  await api?.close();
});

const as = (role: "admin" | "viewer") => ({
  get: (path: string) => request(api.app).get(path).auth(api.token(role), { type: "bearer" }),
  post: (path: string, body: object = {}) => request(api.app).post(path).auth(api.token(role), { type: "bearer" }).send(body),
});

/** A crawl in Redis, as saveCrawlInfo() writes it; close() deletes it. */
async function newCrawl(siteId: string, startedAt = new Date()): Promise<string> {
  const id = newCrawlId();
  await saveCrawlInfo(api.redis, { id, siteId, maxPages: 10, maxDepth: 1, mode: "incremental", startedAt: startedAt.toISOString() });
  api.trackCrawl(id, siteId);
  return id;
}

/** Queues one URL of a crawl and waits for the worker to finish (or fail) it. */
async function runJob(crawlId: string, siteId: string, url: string): Promise<string> {
  const jobId = jobIdFor(crawlId, url);
  const job = await api.queue.add("page", { crawlId, siteId, url, depth: 0 }, { jobId });
  await job.waitUntilFinished(events).catch(() => undefined); // a failure is what some tests want
  return jobId;
}

describe.skipIf(!available)("crawls (ADR-014, ADR-015)", () => {
  it("GET /sites: the configured sites, for the dashboard's rows and the start-crawl form", async () => {
    const res = await as("viewer").get("/sites").expect(200);
    expect(res.body.items).toEqual([
      { id: "aub", name: "AUB Catalogue 2026-27", render: "static" },
      { id: "stanford", name: "Stanford ExploreCourses", render: "browser" },
      { id: "yale", name: "Yale University Catalog", render: "static" },
      { id: "testsite", name: "Local test site", render: "static" },
    ]);
  });

  it("GET /crawls/{id}: progress, and by default the failed URLs with their reasons; filterable by result", async () => {
    const site = `test-${randomUUID().slice(0, 8)}`;
    const crawlId = await newCrawl(site);
    const [done, failed, pending] = ["done", "failed", "pending"].map((name) => `https://t.test/${crawlId}/${name}`) as [string, string, string];
    // What the workers leave behind: three URLs admitted, one done, one failed for good, one still pending.
    const keys = crawlKeys(crawlId);
    await api.redis.sadd(keys.urls, done, failed, pending);
    await api.redis.sadd(keys.done, done);
    await api.redis.sadd(keys.failed, failed);
    await runJob(crawlId, site, failed);

    const res = await as("viewer").get(`/crawls/${crawlId}`).expect(200);
    expect(res.body.crawl).toMatchObject({ id: crawlId, siteId: site, maxPages: 10, maxDepth: 1, progress: { admitted: 3, done: 1, failed: 1, pending: 1, finished: false } });
    expect(res.body).toMatchObject({ result: "failed", total: 1 });
    expect(res.body.urls).toEqual([
      { url: failed, result: "failed", jobId: jobIdFor(crawlId, failed), reason: "HTTP 500; gave up after 4 attempts", attempts: 1, failedAt: expect.any(String) },
    ]);

    const all = await as("viewer").get(`/crawls/${crawlId}?result=all`).expect(200);
    expect(all.body.urls.map((u: { url: string; result: string }) => [u.url, u.result])).toEqual([
      [done, "done"],
      [failed, "failed"],
      [pending, "pending"],
    ]);
    const pendingOnly = await as("viewer").get(`/crawls/${crawlId}?result=pending`).expect(200);
    expect(pendingOnly.body.urls).toEqual([{ url: pending, result: "pending", jobId: jobIdFor(crawlId, pending), reason: null, attempts: null, failedAt: null }]);
    expect((await as("viewer").get(`/crawls/${crawlId}?result=all&limit=1`).expect(200)).body).toMatchObject({ total: 3, urls: [{ url: done }] });

    await as("viewer").get("/crawls/c-does-not-exist").expect(404);
    expect((await as("viewer").get(`/crawls/${crawlId}?result=broken`).expect(400)).body.issues).toEqual([expect.objectContaining({ path: "result" })]);
  });

  it("GET /crawls: newest first, with progress; ?site=&limit=1 is one site's latest (the dashboard's row per site)", async () => {
    const site = `test-${randomUUID().slice(0, 8)}`;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(await newCrawl(site, new Date(Date.now() + i * 1000)));

    const all = await as("viewer").get(`/crawls?site=${site}`).expect(200);
    expect(all.body.items.map((crawl: { id: string }) => crawl.id)).toEqual([...ids].reverse());
    expect(all.body.items[0].progress).toEqual({ admitted: 0, done: 0, failed: 0, pending: 0, finished: false });

    const latest = await as("viewer").get(`/crawls?site=${site}&limit=1`).expect(200);
    expect(latest.body.items.map((crawl: { id: string }) => crawl.id)).toEqual([ids[2]]);
  });

  it("POST /crawls (admin): checks the body, starts the crawl, answers 201 with where to follow it", async () => {
    const res = await as("admin").post("/crawls", { site: "testsite", maxPages: 50 }).expect(201);
    // maxDepth and mode: the defaults
    expect(api.started.at(-1)).toEqual({ siteId: "testsite", limits: { maxPages: 50, maxDepth: 2 }, options: { mode: "incremental" } });
    expect(res.body).toMatchObject({ crawl: { siteId: "testsite", maxPages: 50, maxDepth: 2, mode: "incremental", progress: { admitted: 0 } }, queued: 1, refused: [] });
    expect(res.headers.location).toBe(`/crawls/${res.body.crawl.id}`);

    const unknown = await as("admin").post("/crawls", { site: "harvard" }).expect(400);
    expect(unknown.body.issues).toEqual([expect.objectContaining({ path: "site" })]);
    const zero = await as("admin").post("/crawls", { site: "aub", maxPages: 0 }).expect(400);
    expect(zero.body.issues).toEqual([expect.objectContaining({ path: "maxPages" })]);
  });

  it("POST /crawls: mode full (ADR-018) goes to the crawl starter and comes back on the crawl; any other mode is a 400", async () => {
    const res = await as("admin").post("/crawls", { site: "testsite", maxPages: 5, mode: "full" }).expect(201);
    expect(api.started.at(-1)).toEqual({ siteId: "testsite", limits: { maxPages: 5, maxDepth: 2 }, options: { mode: "full" } });
    expect(res.body.crawl).toMatchObject({ mode: "full" });
    expect((await as("viewer").get(`/crawls/${res.body.crawl.id}`).expect(200)).body.crawl).toMatchObject({ mode: "full" });

    const wrong = await as("admin").post("/crawls", { site: "testsite", mode: "partial" }).expect(400);
    expect(wrong.body.issues).toEqual([expect.objectContaining({ path: "mode" })]);
  });
});

describe.skipIf(!available)("the dead-letter queue (admin only)", () => {
  it("GET /dlq lists the failed jobs; POST /dlq/{id}/retry sends one back, which then works", async () => {
    const site = `test-${randomUUID().slice(0, 8)}`;
    const crawlId = await newCrawl(site);
    const url = `https://t.test/${crawlId}/flaky`;
    failOnce.add(url);
    await api.redis.sadd(crawlKeys(crawlId).urls, url);
    await api.redis.sadd(crawlKeys(crawlId).failed, url);
    const jobId = await runJob(crawlId, site, url);

    const list = await as("admin").get(`/dlq?crawlId=${crawlId}`).expect(200);
    expect(list.body.items).toEqual([expect.objectContaining({ jobId, crawlId, url, lastError: "HTTP 503; gave up after 4 attempts", attempts: 1 })]);
    await as("viewer").get("/dlq").expect(403);
    await as("viewer").post(`/dlq/${jobId}/retry`).expect(403);

    const retried = await as("admin").post(`/dlq/${jobId}/retry`).expect(200);
    expect(retried.body.retried).toMatchObject({ jobId, url });
    await (await api.queue.getJob(jobId))!.waitUntilFinished(events);
    expect((await as("admin").get(`/dlq?crawlId=${crawlId}`).expect(200)).body.items).toEqual([]);

    // Not in the dead-letter queue any more (it worked): 409. No such job: 404.
    const again = await as("admin").post(`/dlq/${jobId}/retry`).expect(409);
    expect(again.body.error).toMatch(/isn't in the dead-letter queue \(it is completed\)/);
    await as("admin").post("/dlq/no-such-job/retry").expect(404);
  });
});

describe.skipIf(!available)("GET /health (public)", () => {
  it("Postgres and Redis reachable, the queue's length and the workers connected, with no token", async () => {
    // The worker's connection is named once it connects; give it a moment when this test runs alone.
    let res = await request(api.app).get("/health").expect(200);
    for (let i = 0; i < 20 && res.body.queue.workers.count === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      res = await request(api.app).get("/health").expect(200);
    }
    expect(res.body).toMatchObject({ status: "ok", service: "api", checks: { postgres: "ok", redis: "ok" } });
    expect(res.body.queue).toMatchObject({ length: expect.any(Number), active: expect.any(Number), failed: expect.any(Number) });
    expect(res.body.queue.workers).toEqual({ count: 1, names: [workerName] }); // the test worker on this queue
  });
});
