import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";

import { deleteKeysUnder } from "../../test/support/cleanup.js";
import { REDIS_URL, redisAvailable } from "../../test/support/services.js";
import { RedisTokenBucket } from "./ratelimit.js";

/**
 * The Lua token bucket against a real Redis (the test db, or the CI service).
 * Each test uses its own key prefix, so tests never share a bucket; afterAll
 * deletes every bucket they made.
 */
const available = await redisAvailable();
const connections: Redis[] = [];
const prefixes = new Set<string>();

function worker(prefix: string): RedisTokenBucket {
  const redis = new Redis(REDIS_URL);
  connections.push(redis);
  prefixes.add(prefix);
  return new RedisTokenBucket(redis, { keyPrefix: prefix });
}

afterAll(async () => {
  if (connections[0]) for (const prefix of prefixes) await deleteKeysUnder(connections[0], prefix);
  for (const c of connections) c.disconnect();
});

describe.skipIf(!available)("RedisTokenBucket (Lua, real Redis)", () => {
  it("the first request goes at once; the next one is told to wait about one gap", async () => {
    const bucket = worker(`test:${randomUUID()}:`);
    expect(await bucket.tryTake("site.test", 500)).toBe(0);
    const wait = await bucket.tryTake("site.test", 500);
    expect(wait).toBeGreaterThan(400);
    expect(wait).toBeLessThanOrEqual(500);
  });

  it("two servers, one token: 8 workers asking at the same instant, exactly one gets it", async () => {
    const prefix = `test:${randomUUID()}:`;
    const workers = Array.from({ length: 8 }, () => worker(prefix));
    const answers = await Promise.all(workers.map((w) => w.tryTake("site.test", 1000)));
    expect(answers.filter((wait) => wait === 0)).toHaveLength(1);
  });

  it("8 workers sharing one bucket stay at one request per gap in total", async () => {
    const prefix = `test:${randomUUID()}:`;
    const gapMs = 100;
    const grants: number[] = [];
    const workers = Array.from({ length: 8 }, () => worker(prefix));
    // 8 workers, 2 requests each = 16 requests; at one per 100 ms that takes about 1.5 s.
    await Promise.all(
      workers.map(async (w) => {
        for (let i = 0; i < 2; i++) {
          await w.waitTurn("site.test", gapMs);
          grants.push(Date.now());
        }
      }),
    );
    grants.sort((a, b) => a - b);
    const gaps = grants.slice(1).map((t, i) => t - grants[i]!);
    // Granted on Redis's clock, measured on ours after the reply: allow a little network jitter.
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(gapMs - 30);
    expect(grants[grants.length - 1]! - grants[0]!).toBeGreaterThanOrEqual(15 * gapMs - 50);
  });

  it("each host has its own bucket", async () => {
    const bucket = worker(`test:${randomUUID()}:`);
    expect(await bucket.tryTake("a.test", 1000)).toBe(0);
    expect(await bucket.tryTake("b.test", 1000)).toBe(0);
  });

  it("pauseHost (Retry-After) blocks the host for every worker, then one gap more", async () => {
    const prefix = `test:${randomUUID()}:`;
    const [a, b] = [worker(prefix), worker(prefix)];
    await a.pauseHost("site.test", 300);
    const wait = await b.tryTake("site.test", 100);
    expect(wait).toBeGreaterThan(250);
    expect(wait).toBeLessThanOrEqual(300);
    const waited = await b.waitTurn("site.test", 100);
    expect(waited).toBeGreaterThanOrEqual(250 + 100 - 30);
  });
});
