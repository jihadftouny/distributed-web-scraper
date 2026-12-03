import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

import { Job } from "bullmq";
import { Redis } from "ioredis";
import pg from "pg";

import { createCrawlQueue, crawlKeys, crawlProgress, jobIdFor, newCrawlId, saveCrawlInfo, type CrawlInfo, type CrawlJobData } from "../queue/crawlQueue.js";
import { RedisFrontier } from "../queue/redisFrontier.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * Proof for M3 (and failure scenario 1 of the brief): kill a worker in the
 * middle of its jobs; another worker picks them up; nothing is lost, nothing
 * is duplicated.
 *
 *   npm run prove:kill -- [--workers 4] [--pages 60] [--latency-ms 1500]
 *
 * Runs on the host against the compose stack: starts the workers and the test
 * site (each page answers after --latency-ms, so jobs are mid-flight when the
 * kill lands), queues a crawl, waits until some pages are done, then
 * `docker kill`s a worker that holds active jobs (SIGKILL: no clean-up, no
 * goodbye). It then waits for the crawl to finish and checks:
 *   - nothing lost: every admitted URL is done, none failed, one row each in Postgres
 *   - nothing duplicated: one row per URL (the unique constraint)
 *   - the killed jobs ran again elsewhere (started twice), and how long that took;
 *     a job that finished on the worker between the snapshot of its active jobs
 *     and the kill landing wasn't killed, and is listed apart (at least one job
 *     must really have been interrupted)
 */

const log = createLogger("prove-kill");
setLogLevel("info");

const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/scraper";
const TEST_SERVER_HOST = process.env.TEST_SERVER_HOST_URL ?? "http://localhost:4100";
/** The test site as the workers reach it inside the compose network. */
const START_URL = "http://testserver:4100/";

function compose(args: string[], env: Record<string, string> = {}): string {
  log.info("docker compose", { args: args.join(" ") });
  return execFileSync("docker", ["compose", ...args], { encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      workers: { type: "string", default: "4" },
      pages: { type: "string", default: "60" },
      "latency-ms": { type: "string", default: "1500" },
      "timeout-s": { type: "string", default: "240" },
    },
  });
  const workers = Number(values.workers);
  const pages = Number(values.pages);
  const latencyMs = values["latency-ms"];
  const timeoutMs = Number(values["timeout-s"]) * 1000;

  compose(["up", "-d", "--wait", "db", "redis"]);
  compose(["up", "-d", "--force-recreate", "testserver"], { TEST_SERVER_LATENCY_MS: latencyMs });
  compose(["up", "-d", "--scale", `worker=${workers}`, "--no-recreate", "worker"], { TEST_SITE_INTERVAL_MS: "50" });
  await sleep(4000); // workers connect and run migrations
  await fetch(`${TEST_SERVER_HOST}/__reset`);

  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  const queue = createCrawlQueue(redis);
  const db = new pg.Client({ connectionString: DATABASE_URL });
  await db.connect();
  try {
    const crawl: CrawlInfo = { id: newCrawlId(), siteId: "testsite", maxPages: pages, maxDepth: 3, mode: "incremental", startedAt: new Date().toISOString() };
    await saveCrawlInfo(redis, crawl);
    await new RedisFrontier(redis, queue, crawl).addIfNew(START_URL, 0);
    log.info("crawl queued", { crawlId: crawl.id, pages, workers, latencyMs });

    // Wait until the crawl is well under way and some worker holds active jobs.
    let victim: { worker: string; jobs: Job<CrawlJobData>[] } | null = null;
    for (const startedAt = Date.now(); Date.now() - startedAt < 60_000; await sleep(300)) {
      const { done } = await crawlProgress(redis, crawl.id);
      if (done < 5) continue;
      const active = (await queue.getJobs(["active"])).filter((j) => j.data.crawlId === crawl.id && j.processedBy);
      const byWorker = new Map<string, Job<CrawlJobData>[]>();
      for (const j of active) byWorker.set(j.processedBy!, [...(byWorker.get(j.processedBy!) ?? []), j]);
      const busiest = [...byWorker.entries()].sort((a, b) => b[1].length - a[1].length)[0];
      if (busiest) {
        victim = { worker: busiest[0], jobs: busiest[1] };
        break;
      }
    }
    if (!victim) throw new Error("no worker held an active job within 60 s");

    const killedAt = Date.now();
    execFileSync("docker", ["kill", victim.worker], { stdio: "ignore" });
    // `docker kill` has returned: the worker is dead. A job of its that is in
    // the done set now finished before the kill landed (between the snapshot of
    // active jobs and the kill), so it wasn't killed; the rest were interrupted.
    // No other worker can have finished them yet: their locks haven't run out.
    const doneAtKill = new Set(await redis.smembers(crawlKeys(crawl.id).done));
    const finishedFirst = victim.jobs.filter((j) => doneAtKill.has(j.data.url)).map((j) => j.data.url);
    const killedUrls = victim.jobs.filter((j) => !doneAtKill.has(j.data.url)).map((j) => j.data.url);
    log.warn("killed a worker in the middle of its jobs", { container: victim.worker, activeJobs: victim.jobs.length, interrupted: killedUrls.join(" "), finishedBeforeTheKill: finishedFirst.join(" ") || "none" });

    // Wait for the crawl to finish, and note when each killed job was done.
    const recoveredAt = new Map<string, number>();
    let progress = await crawlProgress(redis, crawl.id);
    while (!progress.finished) {
      if (Date.now() - killedAt > timeoutMs) throw new Error(`crawl not finished ${timeoutMs / 1000} s after the kill: ${JSON.stringify(progress)}`);
      await sleep(500);
      for (const url of killedUrls) {
        if (!recoveredAt.has(url) && (await redis.sismember(crawlKeys(crawl.id).done, url))) recoveredAt.set(url, Date.now() - killedAt);
      }
      progress = await crawlProgress(redis, crawl.id);
    }
    for (const url of killedUrls) {
      if (!recoveredAt.has(url) && (await redis.sismember(crawlKeys(crawl.id).done, url))) recoveredAt.set(url, Date.now() - killedAt);
    }

    // Checks.
    const admitted = await redis.smembers(crawlKeys(crawl.id).urls);
    const { rows } = await db.query<{ rows: string; urls: string }>(
      "SELECT count(*) AS rows, count(DISTINCT url) AS urls FROM pages_raw WHERE url = ANY($1)",
      [admitted],
    );
    const dbRows = Number(rows[0]!.rows);
    const dbUrls = Number(rows[0]!.urls);
    const restarts: Record<string, number> = {};
    for (const url of killedUrls) {
      const job = await Job.fromId<CrawlJobData>(queue, jobIdFor(crawl.id, url));
      restarts[url] = job?.attemptsStarted ?? -1;
    }
    const requests = (await (await fetch(`${TEST_SERVER_HOST}/__requests`)).json()) as { path: string }[];
    const fetchesOfKilled = killedUrls.map((u) => requests.filter((r) => START_URL.replace(/\/$/, "") + r.path === u).length);

    const lost = admitted.length - progress.done;
    // At least one job must really have been interrupted, and every one of them run again elsewhere.
    const recovered = killedUrls.length > 0 && Object.values(restarts).every((n) => n >= 2);
    const ok = progress.failed === 0 && lost === 0 && dbRows === admitted.length && dbUrls === dbRows && recovered;
    console.log("");
    console.log(`Killed ${victim.worker} while it held ${victim.jobs.length} active job(s): ${killedUrls.length} interrupted, ${finishedFirst.length} finished before the kill landed.`);
    console.log(`  admitted URLs           ${admitted.length}`);
    console.log(`  done / failed           ${progress.done} / ${progress.failed}`);
    console.log(`  lost (admitted - done)  ${lost}`);
    console.log(`  rows in Postgres        ${dbRows} (distinct URLs ${dbUrls})`);
    for (const [i, url] of killedUrls.entries()) {
      console.log(`  killed job ${url}: started ${restarts[url]} times, fetched ${fetchesOfKilled[i]} times, done ${((recoveredAt.get(url) ?? NaN) / 1000).toFixed(1)} s after the kill`);
    }
    for (const url of finishedFirst) console.log(`  not killed: ${url} finished on the worker before the kill landed`);
    if (killedUrls.length === 0) console.log("  no job was interrupted, so nothing shows recovery: run again with a larger --latency-ms");
    console.log("");
    console.log(ok ? "PASS: nothing lost, nothing duplicated; the killed jobs were picked up by other workers." : "FAIL: see the numbers above.");
    log.info("proof finished", { ok, crawlId: crawl.id, ...progress, admittedUrls: admitted.length, dbRows, dbUrls });
    process.exitCode = ok ? 0 : 1;
  } finally {
    await db.end();
    await queue.close();
    redis.disconnect();
    // Bring the stack back to the requested size (replaces the killed container) and the test site to normal speed.
    compose(["up", "-d", "--scale", `worker=${workers}`, "worker"]);
    compose(["up", "-d", "--force-recreate", "testserver"], { TEST_SERVER_LATENCY_MS: "0" });
  }
}

main().catch((error: unknown) => {
  log.error("proof stopped with an error", { error });
  process.exitCode = 1;
});
