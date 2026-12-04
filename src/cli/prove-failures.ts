import { parseArgs } from "node:util";

import { Job } from "bullmq";
import { Redis } from "ioredis";

import { createCrawlQueue, crawlProgress, jobIdFor, newCrawlId, saveCrawlInfo, type CrawlJobData } from "../queue/crawlQueue.js";
import { listDeadLetters, retryDeadLetter } from "../queue/deadLetters.js";
import { RedisFrontier } from "../queue/redisFrontier.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * Proof for M4: the brief's failure scenarios 2 to 4, plus an admin retry from
 * the dead-letter queue, against the local test site. (Scenario 1, a worker
 * killed mid-task, is `npm run prove:kill`.)
 *
 *   npm run prove:failures -- [--site-url http://testserver:4100] [--server-url http://localhost:4100]
 *
 * Needs workers running (`docker compose up -d --scale worker=4`, or workers
 * on the host with --site-url http://localhost:4100). Each scenario is its own
 * one-page crawl, all started together. The test server's own record of when
 * each request arrived gives the waits between attempts.
 */

const log = createLogger("prove-failures");
setLogLevel("info");

interface Scenario {
  name: string;
  /** Path on the test site; see src/testserver/server.ts for what each one does. */
  path: string;
  expect: "completed" | "failed";
  /** What the scenario must show, checked against the numbers. */
  check: (r: Result) => string | null;
  /** Run after the first outcome: the admin retry from the dead-letter queue. */
  retryFromDlq?: boolean;
}

interface Result {
  state: string;
  attempts: number;
  requests: number;
  gapsS: number[];
  lastError: string;
  afterRetry?: { state: string; attempts: number; requests: number };
}

const SCENARIOS: Scenario[] = [
  {
    name: "2a. Network timeout, then success",
    path: "/scenario/timeout/t-recovers?times=2&hangMs=8000",
    expect: "completed",
    check: (r) => (r.requests === 3 ? null : `expected 3 requests (2 timeouts, then success), got ${r.requests}`),
  },
  {
    name: "2b. Network timeout every time: dead-letter queue",
    path: "/scenario/timeout/t-dead?times=99&hangMs=8000",
    expect: "failed",
    check: (r) => (r.attempts === 4 && /network error/.test(r.lastError) ? null : `expected 4 attempts ending in a network error, got ${r.attempts}: ${r.lastError}`),
  },
  {
    name: "3. Throttled (429, Retry-After: 3): waits, then success",
    path: "/scenario/throttle/r-429?times=2&retryAfter=3",
    expect: "completed",
    check: (r) => (r.requests === 3 && r.gapsS.every((g) => g >= 3) ? null : `expected 3 requests at least 3 s apart, got ${r.requests} with gaps ${r.gapsS.join(", ")} s`),
  },
  {
    name: "4. A URL that always fails: dead-letter queue with its error",
    path: "/scenario/always-fail/f-500?status=500",
    expect: "failed",
    check: (r) => (r.attempts === 4 && /HTTP 500/.test(r.lastError) ? null : `expected 4 attempts ending in HTTP 500, got ${r.attempts}: ${r.lastError}`),
  },
  {
    name: "DLQ. Fails 5 times (out of attempts), admin retries it, it recovers",
    path: "/scenario/flaky/x-retry?times=5&status=503",
    expect: "failed",
    retryFromDlq: true,
    check: (r) =>
      // After the retry the site answers 503 once more (its 5th failure), then 200: two requests.
      r.attempts === 4 && r.afterRetry?.state === "completed" && r.afterRetry.requests === 2
        ? null
        : `expected 4 attempts into the DLQ, then success on the 2nd request after the retry; got ${JSON.stringify(r)}`,
  },
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "site-url": { type: "string", default: "http://testserver:4100" },
      "server-url": { type: "string", default: process.env.TEST_SERVER_HOST_URL ?? "http://localhost:4100" },
      "timeout-s": { type: "string", default: "180" },
    },
  });
  const siteUrl = values["site-url"].replace(/\/$/, "");
  const serverUrl = values["server-url"].replace(/\/$/, "");
  const timeoutMs = Number(values["timeout-s"]) * 1000;

  const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: null });
  const queue = createCrawlQueue(redis);
  await fetch(`${serverUrl}/__reset`);
  try {
    // Start every scenario at once, each as a one-page crawl.
    const runs = await Promise.all(
      SCENARIOS.map(async (s) => {
        const crawlId = newCrawlId();
        const url = `${siteUrl}${s.path}`;
        await saveCrawlInfo(redis, { id: crawlId, siteId: "testsite", maxPages: 1, maxDepth: 0, mode: "incremental", startedAt: new Date().toISOString() });
        await new RedisFrontier(redis, queue, { id: crawlId, siteId: "testsite", maxPages: 1, maxDepth: 0, mode: "incremental", startedAt: "" }).addIfNew(url, 0);
        log.info("scenario queued", { scenario: s.name, url, crawlId });
        return { s, crawlId, url };
      }),
    );

    const results = await Promise.all(
      runs.map(async ({ s, crawlId, url }) => {
        await waitFinished(redis, crawlId, timeoutMs);
        const first = await outcome(queue, crawlId, url, serverUrl, s.path);
        if (s.retryFromDlq) {
          const inDlq = (await listDeadLetters(queue, crawlId)).some((l) => l.url === url);
          log.info("dead letter found; an admin retries it", { scenario: s.name, inDlq });
          await retryDeadLetter(queue, redis, jobIdFor(crawlId, url));
          await waitFinished(redis, crawlId, timeoutMs);
          const second = await outcome(queue, crawlId, url, serverUrl, s.path);
          first.afterRetry = { state: second.state, attempts: second.attempts, requests: second.requests - first.requests };
        }
        return { s, r: first };
      }),
    );

    let allOk = true;
    console.log("");
    for (const { s, r } of results) {
      const problem = r.state === s.expect ? s.check(r) : `expected ${s.expect}, ended ${r.state}`;
      allOk &&= problem === null;
      console.log(`${problem === null ? "PASS" : "FAIL"}  ${s.name}`);
      console.log(`      ended: ${r.state}   attempts: ${r.attempts}   requests the site received: ${r.requests}   waits between them: ${r.gapsS.map((g) => `${g.toFixed(1)} s`).join(", ") || "none"}`);
      if (r.lastError) console.log(`      ${r.state === "completed" ? "last failed attempt" : "last error"}: ${r.lastError}`);
      if (r.afterRetry) console.log(`      after the admin retry: ${r.afterRetry.state}, ${r.afterRetry.attempts} attempt(s), ${r.afterRetry.requests} more request(s)`);
      if (problem) console.log(`      problem: ${problem}`);
    }
    console.log("");
    console.log(allOk ? "PASS: every failure scenario behaved as the brief asks." : "FAIL: see above.");
    process.exitCode = allOk ? 0 : 1;
  } finally {
    await queue.close();
    redis.disconnect();
  }
}

async function waitFinished(redis: Redis, crawlId: string, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (!(await crawlProgress(redis, crawlId)).finished) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`crawl ${crawlId} not finished after ${timeoutMs / 1000} s`);
    await sleep(500);
  }
}

async function outcome(queue: ReturnType<typeof createCrawlQueue>, crawlId: string, url: string, serverUrl: string, path: string): Promise<Result> {
  const job = await Job.fromId<CrawlJobData>(queue, jobIdFor(crawlId, url));
  const records = (await (await fetch(`${serverUrl}/__requests`)).json()) as { path: string; at: number }[];
  const times = records.filter((r) => r.path === path).map((r) => r.at).sort((a, b) => a - b);
  return {
    state: job ? await job.getState() : "missing",
    attempts: job?.attemptsMade ?? 0,
    requests: times.length,
    gapsS: times.slice(1).map((t, i) => (t - times[i]!) / 1000),
    lastError: job?.failedReason ?? "",
  };
}

main().catch((error: unknown) => {
  log.error("proof stopped with an error", { error });
  process.exitCode = 1;
});
