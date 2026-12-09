import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { deleteCrawlKeys } from "../../test/support/cleanup.js";
import { REDIS_URL, redisAvailable } from "../../test/support/services.js";
import { crawlChangeRates, recordNewVersion } from "./changeRate.js";
import { crawlKeys, saveCrawlInfo } from "./crawlQueue.js";

/** Decision C3's change-rate data: pages with a new version, counted once per crawl, and listed per crawl. */
const available = await redisAvailable();
const CRAWL = `ctest${randomUUID().slice(0, 8)}`;
let redis: Redis;

beforeAll(async () => {
  if (!available) return;
  redis = new Redis(REDIS_URL);
  await saveCrawlInfo(redis, { id: CRAWL, siteId: "aub", maxPages: 10, maxDepth: 2, mode: "incremental", startedAt: new Date().toISOString() });
  await redis.sadd(crawlKeys(CRAWL).done, "u1", "u2", "u3", "u4");
});

afterAll(async () => {
  if (!redis) return;
  await deleteCrawlKeys(redis, CRAWL, "aub");
  redis.disconnect();
});

describe.runIf(available)("pages changed per crawl", () => {
  it("counts each document once, logs the running count, and reports the rate per crawl", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    try {
      expect(await recordNewVersion(redis, CRAWL, "aub", "https://aub.example/a", 2)).toBe(1);
      expect(await recordNewVersion(redis, CRAWL, "aub", "https://aub.example/a", 2)).toBe(1); // a job run twice
      expect(await recordNewVersion(redis, CRAWL, "aub", "https://aub.example/b", 3)).toBe(2);
      expect(lines.some((l) => l.includes(`[change-rate] page got a new version crawlId=${CRAWL} site=aub documentKey=https://aub.example/b version=3 changedThisCrawl=2`))).toBe(true);
    } finally {
      spy.mockRestore();
    }
    const rates = await crawlChangeRates(redis, 500);
    expect(rates.find((r) => r.crawlId === CRAWL)).toMatchObject({ site: "aub", pagesDone: 4, pagesChanged: 2, changedPct: 50 });
  });
});
