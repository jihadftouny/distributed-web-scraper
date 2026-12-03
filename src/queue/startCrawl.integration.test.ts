import { randomUUID } from "node:crypto";

import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { deleteCrawlKeys, deleteKeysUnder } from "../../test/support/cleanup.js";
import { DATABASE_URL, postgresAvailable, REDIS_URL, redisAvailable } from "../../test/support/services.js";
import { createCrawlServices, type CrawlServices } from "../crawler/services.js";
import { testSite } from "../crawler/sites/testsite.js";
import type { SiteConfig } from "../crawler/types.js";
import { loadConfig } from "../shared/config.js";
import { startTestServer, type TestServer } from "../testserver/server.js";
import { CRAWL_JOB_OPTIONS, crawlIndexKeys, crawlKeys, crawlProgress, loadCrawlInfo, recentCrawlIds, type CrawlJobData } from "./crawlQueue.js";
import { startCrawl } from "./startCrawl.js";

/**
 * startCrawl() (the CLI's `npm run crawl` and the API's POST /crawls) against
 * real Redis and Postgres and the local test site, on a queue of its own.
 * The site gets an id of its own, so its index never mixes with real crawls;
 * everything it wrote is deleted afterwards.
 */
const available = (await redisAvailable()) && (await postgresAvailable());

let server: TestServer;
let services: CrawlServices;
let queue: Queue<CrawlJobData>;
let site: SiteConfig;
const created: string[] = [];

beforeAll(async () => {
  if (!available) return;
  server = await startTestServer({ pages: 5 });
  services = await createCrawlServices(loadConfig({ DATABASE_URL, REDIS_URL }));
  queue = new Queue<CrawlJobData>(`test-start-${randomUUID().slice(0, 8)}`, { connection: services.redis, defaultJobOptions: CRAWL_JOB_OPTIONS });
  site = { ...testSite(server.url, 1), id: `test-${randomUUID().slice(0, 8)}` };
});

afterAll(async () => {
  if (!available) return;
  await queue.obliterate({ force: true });
  await queue.close();
  for (const id of created) await deleteCrawlKeys(services.redis, id, site.id);
  await services.redis.del(crawlIndexKeys.site(site.id));
  // The robots.txt check took its turn from the test server's bucket (the crawl services' default prefix).
  await deleteKeysUnder(services.redis, `crawler:bucket:${new URL(server.url).host}`);
  await services.close();
  await server.close();
});

describe.skipIf(!available)("startCrawl (real Redis, Postgres and the test site)", () => {
  it("creates the crawl, lists it first, and queues its start URL after robots.txt allowed it", async () => {
    const { crawl, queued, refused } = await startCrawl(services, queue, site, { maxPages: 5, maxDepth: 1 });
    created.push(crawl.id);

    expect({ queued, refused }).toEqual({ queued: 1, refused: [] });
    expect(await loadCrawlInfo(services.redis, crawl.id)).toEqual(crawl);
    expect(crawl).toMatchObject({ siteId: site.id, maxPages: 5, maxDepth: 1, mode: "incremental" }); // the default mode
    expect((await recentCrawlIds(services.redis, { limit: 50 }))[0]).toBe(crawl.id);

    const jobs = await queue.getJobs(["waiting"]);
    expect(jobs.map((job) => job.data)).toEqual([{ crawlId: crawl.id, siteId: site.id, url: `${server.url}/`, depth: 0 }]);
    // The start URL counts toward the page limit like any other URL.
    expect(await crawlProgress(services.redis, crawl.id)).toEqual({ admitted: 1, done: 0, failed: 0, pending: 1, finished: false });
    expect(server.requests().map((r) => r.path)).toContain("/robots.txt");
  });

  it("the mode is saved with the crawl, where every worker reads it for each job (ADR-018)", async () => {
    const { crawl } = await startCrawl(services, queue, site, { maxPages: 5, maxDepth: 0 }, { mode: "full" });
    created.push(crawl.id);
    expect(crawl.mode).toBe("full");
    expect(await loadCrawlInfo(services.redis, crawl.id)).toMatchObject({ id: crawl.id, mode: "full" });
    expect(await services.redis.hget(crawlKeys(crawl.id).info, "mode")).toBe("full");
  });

  it("a start URL the gate refuses is reported and never queued", async () => {
    const outside = { ...site, startUrls: [`${server.url}/__reset`] }; // the test site's control routes are out of scope
    const { crawl, queued, refused } = await startCrawl(services, queue, outside, { maxPages: 5, maxDepth: 0 });
    created.push(crawl.id);
    expect({ queued, refused }).toEqual({ queued: 0, refused: [`${server.url}/__reset`] });
    expect((await queue.getJobs(["waiting"])).filter((job) => job.data.crawlId === crawl.id)).toHaveLength(0);
  });

  it("a site's crawls, newest first: the dashboard's latest crawl per site (ADR-015)", async () => {
    const ids = await recentCrawlIds(services.redis, { siteId: site.id, limit: 10 });
    expect(ids).toEqual([...created].reverse());
    expect(await recentCrawlIds(services.redis, { siteId: site.id, limit: 1 })).toEqual([created.at(-1)]);
  });
});
