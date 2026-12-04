import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { Job, type Queue } from "bullmq";
import { Redis } from "ioredis";

import { renderChart } from "../bench/chart.js";
import { formatSplit, fromCsv, pagesPerMinute, siteLoad, summarize, toCsv, type BenchRun, type LoggedRequest, type RunKind } from "../bench/results.js";
import { createCrawlQueue, crawlKeys, crawlProgress, jobIdFor, newCrawlId, saveCrawlInfo, type CrawlInfo, type CrawlJobData } from "../queue/crawlQueue.js";
import { queueStatus } from "../queue/queueStatus.js";
import { RedisFrontier } from "../queue/redisFrontier.js";
import { loadConfig } from "../shared/config.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * The scaling benchmark (brief §3.3): the same test-site pages crawled with
 * 1, 2 and 4 workers; time and pages per minute for each run, in a CSV and a
 * chart.
 *
 *   npm run bench -- [--workers 1,2,4] [--repeats 2] [--latency-ms 900]
 *                    [--interval-ms <as the workers run now>] [--loose-interval-ms 20]
 *                    [--max-pages 1000] [--max-depth 3] [--timeout-s 900]
 *                    [--out docs/benchmark] [--skip-warmup]
 *   npm run bench -- --chart-only [--out docs/benchmark]   redraw the chart from the CSV
 *
 * Runs on the host against the compose stack (`docker compose up -d` first),
 * only ever against the local test site:
 *   1. Reads how the stack runs now (worker count, their rate limit and
 *      concurrency, the test site's delay), to put it back that way at the end.
 *   2. Restarts the test site with a delay before every page (--latency-ms),
 *      so a page costs time the way a real one does, not only its turn in the
 *      rate limit.
 *   3. One warm-up crawl, not measured: after it every page is saved, so every
 *      measured run is the same re-crawl (the site answers 304 to the saved
 *      ETag, ADR-008) instead of the first run writing and the rest not.
 *   4. For each pass (--repeats) and each condition (the rate limit as
 *      configured; then a looser one, --loose-interval-ms, 0 to skip), the
 *      workers are recreated with that limit, then for each worker count:
 *      scale (`docker compose up -d --scale worker=N --no-recreate`), wait
 *      until exactly those N workers are connected to the queue, start a new
 *      crawl (new id: nothing skipped as seen), wait until done + failed =
 *      admitted, and record the wall time, pages per minute, how the jobs
 *      split across workers, how long each job held its slot, and what the
 *      site itself received (its request log).
 *   5. Writes <out>/runs.csv and <out>/scaling.svg after every run.
 *   6. Always (even after an error): the test site and the workers go back to
 *      how step 1 found them.
 */

const log = createLogger("bench");
const USAGE =
  "Usage: npm run bench -- [--workers 1,2,4] [--repeats 2] [--latency-ms 900] [--interval-ms N] [--loose-interval-ms 20] [--max-pages 1000] [--max-depth 3] [--timeout-s 900] [--out docs/benchmark] [--skip-warmup] | --chart-only [--out docs/benchmark]";

/** The test site as the host reaches it (its request log, reset), and as the workers reach it (the start URL). */
const TEST_SERVER_HOST = process.env.TEST_SERVER_HOST_URL ?? "http://localhost:4100";
const START_URL = process.env.BENCH_START_URL ?? "http://testserver:4100/";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Options {
  workers: number[];
  repeats: number;
  latencyMs: number;
  intervalMs: number | undefined;
  looseIntervalMs: number;
  maxPages: number;
  maxDepth: number;
  timeoutS: number;
  out: string;
  skipWarmup: boolean;
  chartOnly: boolean;
}

function readOptions(): Options {
  const { values } = parseArgs({
    options: {
      workers: { type: "string", default: "1,2,4" },
      repeats: { type: "string", default: "2" },
      "latency-ms": { type: "string", default: "900" },
      "interval-ms": { type: "string" },
      "loose-interval-ms": { type: "string", default: "20" },
      "max-pages": { type: "string", default: "1000" },
      "max-depth": { type: "string", default: "3" },
      "timeout-s": { type: "string", default: "900" },
      out: { type: "string", default: "docs/benchmark" },
      "skip-warmup": { type: "boolean", default: false },
      "chart-only": { type: "boolean", default: false },
    },
  });
  const workers = values.workers.split(",").map((w) => whole(w.trim(), "--workers", 1));
  if (workers.length === 0) throw new Error(`--workers names no worker count.\n${USAGE}`);
  return {
    workers,
    repeats: whole(values.repeats, "--repeats", 1),
    latencyMs: whole(values["latency-ms"], "--latency-ms", 0),
    intervalMs: values["interval-ms"] === undefined ? undefined : whole(values["interval-ms"], "--interval-ms", 1),
    looseIntervalMs: whole(values["loose-interval-ms"], "--loose-interval-ms", 0),
    maxPages: whole(values["max-pages"], "--max-pages", 1),
    maxDepth: whole(values["max-depth"], "--max-depth", 0),
    timeoutS: whole(values["timeout-s"], "--timeout-s", 1),
    out: values.out,
    skipWarmup: values["skip-warmup"],
    chartOnly: values["chart-only"],
  };
}

function whole(raw: string, name: string, min: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`${name} must be a whole number of at least ${min} (got "${raw}").\n${USAGE}`);
  return value;
}

// --- Docker ------------------------------------------------------------------

/** The settings compose puts into the containers it creates (read by docker-compose.yml). */
interface StackEnv {
  intervalMs: number;
  latencyMs: number;
  concurrency: number;
}

function compose(args: string[], env: StackEnv): void {
  const vars = { TEST_SITE_INTERVAL_MS: String(env.intervalMs), TEST_SERVER_LATENCY_MS: String(env.latencyMs), WORKER_CONCURRENCY: String(env.concurrency) };
  log.info("docker compose", { args: args.join(" "), ...vars });
  execFileSync("docker", ["compose", ...args], { encoding: "utf8", env: { ...process.env, ...vars }, stdio: ["ignore", "inherit", "inherit"] });
}

interface Container {
  name: string;
  /** What the worker inside calls itself (os.hostname()), and so its name on the queue. */
  hostname: string;
  env: Record<string, string>;
}

/** The running containers of one compose service, with their settings. */
function containersOf(service: string): Container[] {
  const ids = execFileSync("docker", ["compose", "ps", "-q", service], { encoding: "utf8" }).split(/\s+/).filter(Boolean);
  if (ids.length === 0) return [];
  const raw = JSON.parse(execFileSync("docker", ["inspect", ...ids], { encoding: "utf8" })) as Array<{ Name: string; Config: { Hostname: string; Env: string[] } }>;
  return raw.map((c) => ({
    name: c.Name.replace(/^\//, ""),
    hostname: c.Config.Hostname,
    env: Object.fromEntries(c.Config.Env.map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)])),
  }));
}

// --- The stack ---------------------------------------------------------------

class Bench {
  /** Worker container hostname -> container name, for the job split. */
  private readonly names = new Map<string, string>();

  constructor(
    private readonly redis: Redis,
    private readonly queue: Queue<CrawlJobData>,
    private readonly options: Options,
  ) {}

  /** Restarts the test site with a delay before every page, and checks the delay from the host. */
  async setTestSite(env: StackEnv): Promise<void> {
    compose(["up", "-d", "--no-deps", "--force-recreate", "testserver"], env);
    const startedAt = Date.now();
    for (;;) {
      try {
        const res = await fetch(`${TEST_SERVER_HOST}/__reset`);
        if (res.ok) break;
      } catch {
        // not listening yet
      }
      if (Date.now() - startedAt > 30_000) throw new Error(`the test site did not answer at ${TEST_SERVER_HOST} within 30 s`);
      await sleep(250);
    }
    const timings: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      await (await fetch(`${TEST_SERVER_HOST}/page/1`)).text();
      timings.push(Date.now() - t0);
    }
    await fetch(`${TEST_SERVER_HOST}/__reset`);
    const [container] = containersOf("testserver");
    log.info("test site ready", { container: container?.name, latencyMs: container?.env.TEST_SERVER_LATENCY_MS, pages: container?.env.TEST_SERVER_PAGES, pageFetchFromHostMs: timings.join(" ") });
  }

  /**
   * Scales the workers to n with the given rate limit. `recreate`: every
   * worker container is made again (needed when the limit changes: a worker
   * reads it once, at start). Then waits until exactly these n workers are
   * connected to the queue.
   */
  async setWorkers(n: number, env: StackEnv, recreate: boolean): Promise<Container[]> {
    compose(["up", "-d", "--no-deps", recreate ? "--force-recreate" : "--no-recreate", "--scale", `worker=${n}`, "worker"], env);
    const containers = containersOf("worker");
    for (const c of containers) this.names.set(c.hostname, c.name);
    const wrong = containers.filter((c) => c.env.TEST_SITE_INTERVAL_MS !== String(env.intervalMs) || c.env.WORKER_CONCURRENCY !== String(env.concurrency));
    if (containers.length !== n) throw new Error(`asked for ${n} workers, ${containers.length} are running`);
    if (wrong.length > 0) throw new Error(`workers running other settings: ${wrong.map((c) => `${c.name} gap=${c.env.TEST_SITE_INTERVAL_MS} concurrency=${c.env.WORKER_CONCURRENCY}`).join(", ")}`);

    const expected = new Set(containers.map((c) => c.hostname));
    const startedAt = Date.now();
    for (;;) {
      const connected = new Set((await queueStatus(this.queue)).workers.names);
      if (connected.size === expected.size && [...expected].every((h) => connected.has(h))) break;
      if (Date.now() - startedAt > 90_000) throw new Error(`workers on the queue ${[...connected].join(" ")} are not the containers ${[...expected].join(" ")} after 90 s`);
      await sleep(500);
    }
    log.info("workers ready", { workers: n, gapMs: env.intervalMs, concurrency: env.concurrency, containers: containers.map((c) => `${c.name}(${c.hostname})`).join(" "), waitedMs: Date.now() - startedAt });
    return containers;
  }

  /** Nothing else may be on the queue while a run is measured. */
  async assertQueueIdle(): Promise<void> {
    const startedAt = Date.now();
    for (;;) {
      const s = await queueStatus(this.queue);
      if (s.waiting === 0 && s.delayed === 0 && s.active === 0) return;
      if (Date.now() - startedAt > 15_000) throw new Error(`the queue is busy (waiting ${s.waiting}, delayed ${s.delayed}, active ${s.active}): another crawl is running; the benchmark needs the workers to itself`);
      await sleep(500);
    }
  }

  /** One crawl of the test site, from the start URL to done + failed = admitted. */
  async run(run: number, kind: RunKind, repeat: number, workers: number, env: StackEnv): Promise<BenchRun> {
    await this.assertQueueIdle();
    await fetch(`${TEST_SERVER_HOST}/__reset`);
    const crawl: CrawlInfo = { id: newCrawlId(), siteId: "testsite", maxPages: this.options.maxPages, maxDepth: this.options.maxDepth, mode: "incremental", startedAt: new Date().toISOString() };
    await saveCrawlInfo(this.redis, crawl);
    log.info("run starting", { run, kind, repeat, workers, gapMs: env.intervalMs, latencyMs: env.latencyMs, crawlId: crawl.id, startUrl: START_URL });

    const startedAt = Date.now();
    await new RedisFrontier(this.redis, this.queue, crawl).addIfNew(START_URL, 0);
    let progress = await crawlProgress(this.redis, crawl.id);
    let lastLog = startedAt;
    while (!progress.finished) {
      if (Date.now() - startedAt > this.options.timeoutS * 1000) throw new Error(`run ${run} not finished after ${this.options.timeoutS} s: ${JSON.stringify(progress)}`);
      await sleep(200);
      progress = await crawlProgress(this.redis, crawl.id);
      if (Date.now() - lastLog >= 10_000) {
        lastLog = Date.now();
        log.info("progress", { run, seconds: Math.round((lastLog - startedAt) / 1000), admitted: progress.admitted, done: progress.done, failed: progress.failed });
      }
    }
    const seconds = (Date.now() - startedAt) / 1000;
    await this.assertQueueIdle(); // the last job's own bookkeeping, before its record is read

    // How the jobs split across the workers, and how long each held its slot.
    const urls = await this.redis.smembers(crawlKeys(crawl.id).urls);
    const byWorker = new Map<string, number>();
    const slots: number[] = [];
    let retries = 0;
    for (let i = 0; i < urls.length; i += 50) {
      const jobs = await Promise.all(urls.slice(i, i + 50).map((url) => Job.fromId<CrawlJobData>(this.queue, jobIdFor(crawl.id, url))));
      for (const job of jobs) {
        if (!job) continue;
        const by = job.processedBy ?? "unknown";
        byWorker.set(by, (byWorker.get(by) ?? 0) + 1);
        if (job.processedOn && job.finishedOn) slots.push(job.finishedOn - job.processedOn);
        // A finished job's attemptsMade includes its last attempt (BullMQ counts it when the job finishes).
        retries += Math.max(0, job.attemptsMade - 1);
      }
    }
    const named = new Map([...byWorker].map(([host, count]) => [this.names.get(host) ?? host, count]));

    // What the site itself received.
    const records = (await (await fetch(`${TEST_SERVER_HOST}/__requests`)).json()) as LoggedRequest[];
    const site = siteLoad(records);

    const result: BenchRun = {
      run,
      kind,
      repeat,
      workers,
      concurrency: env.concurrency,
      intervalMs: env.intervalMs,
      latencyMs: env.latencyMs,
      crawlId: crawl.id,
      startedAt: crawl.startedAt,
      admitted: progress.admitted,
      done: progress.done,
      failed: progress.failed,
      seconds,
      pagesPerMinute: pagesPerMinute(progress.done, progress.failed, seconds),
      siteRequests: site.requests,
      status200: site.status200,
      status304: site.status304,
      siteRequestsPerSecond: site.perSecond,
      minGapMs: site.minGapMs,
      maxInAnySecond: site.maxInAnySecond,
      retries,
      meanSlotMs: slots.length > 0 ? Math.round(slots.reduce((a, b) => a + b, 0) / slots.length) : 0,
      jobsPerWorker: formatSplit(byWorker),
    };
    log.info("run finished", {
      run,
      kind,
      workers,
      seconds: seconds.toFixed(1),
      pagesPerMinute: result.pagesPerMinute.toFixed(1),
      admitted: result.admitted,
      done: result.done,
      failed: result.failed,
      split: [...named].map(([name, count]) => `${name}=${count}`).join(" "),
      siteRequests: site.requests,
      siteStatus: `200x${site.status200} 304x${site.status304}`,
      sitePerSecond: site.perSecond.toFixed(2),
      siteMinGapMs: site.minGapMs,
      siteMaxInAnySecond: site.maxInAnySecond,
      retries,
      meanSlotMs: result.meanSlotMs,
    });
    if (byWorker.size !== workers) log.warn("not every worker took jobs", { workers, tookJobs: byWorker.size });
    if (result.failed > 0) log.warn("some pages failed (see npm run dlq -- list)", { crawlId: crawl.id, failed: result.failed });
    return result;
  }
}

// --- Output ------------------------------------------------------------------

function writeResults(out: string, runs: readonly BenchRun[]): void {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "runs.csv"), toCsv(runs));
  writeChart(out, runs);
  log.info("results written", { csv: join(out, "runs.csv"), chart: join(out, "scaling.svg"), runs: runs.length });
}

function writeChart(out: string, runs: readonly BenchRun[]): void {
  const measured = runs.filter((r) => r.kind !== "warmup");
  if (measured.length === 0) return;
  const pages = Math.max(...measured.map((r) => r.admitted));
  const latency = measured[0]!.latencyMs;
  const counts = [...new Set(measured.map((r) => r.workers))].sort((a, b) => a - b);
  const svg = renderChart(runs, {
    title: `Crawling the same ${pages} test-site pages with ${counts.join(", ").replace(/, (\d+)$/, " and $1")} workers`,
    subtitle: `Every page answers after ${latency} ms. Dots are single runs, lines join their means. Measured ${measured[0]!.startedAt.slice(0, 10)}.`,
  });
  writeFileSync(join(out, "scaling.svg"), svg);
}

function printTable(runs: readonly BenchRun[]): void {
  console.log("");
  console.log("kind        gap ms  workers  pass  seconds  pages/min  site req/s  max in 1 s  slot ms  jobs per worker");
  for (const r of runs) {
    console.log(
      `${r.kind.padEnd(11)} ${String(r.intervalMs).padStart(6)}  ${String(r.workers).padStart(7)}  ${String(r.repeat).padStart(4)}  ${r.seconds.toFixed(1).padStart(7)}  ${r.pagesPerMinute.toFixed(1).padStart(9)}  ${r.siteRequestsPerSecond.toFixed(2).padStart(10)}  ${String(r.maxInAnySecond).padStart(10)}  ${String(r.meanSlotMs).padStart(7)}  ${r.jobsPerWorker}`,
    );
  }
  console.log("");
  console.log("mean per condition: kind, gap, workers, runs, seconds, pages/min, speedup against 1 worker");
  for (const s of summarize(runs)) {
    console.log(`  ${s.kind.padEnd(11)} ${String(s.intervalMs).padStart(4)} ms  ${s.workers} worker(s)  ${s.runs} run(s)  ${s.meanSeconds.toFixed(1)} s  ${s.meanPagesPerMinute.toFixed(1)}/min  x${s.speedup.toFixed(2)}`);
  }
  console.log("");
}

// --- Main --------------------------------------------------------------------

async function main(): Promise<void> {
  const options = readOptions();
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);

  if (options.chartOnly) {
    const runs = fromCsv(readFileSync(join(options.out, "runs.csv"), "utf8"));
    writeChart(options.out, runs);
    log.info("chart redrawn from the CSV", { chart: join(options.out, "scaling.svg"), runs: runs.length });
    return;
  }

  // 1. How the stack runs now: put back exactly this at the end.
  const foundWorkers = containersOf("worker");
  const [foundTestServer] = containersOf("testserver");
  if (foundWorkers.length === 0 || !foundTestServer) throw new Error("the compose stack isn't up (no worker or no testserver): docker compose up -d first");
  const found = {
    workers: foundWorkers.length,
    env: {
      intervalMs: Number(foundWorkers[0]!.env.TEST_SITE_INTERVAL_MS ?? 200),
      concurrency: Number(foundWorkers[0]!.env.WORKER_CONCURRENCY ?? 4),
      latencyMs: Number(foundTestServer.env.TEST_SERVER_LATENCY_MS ?? 0),
    },
  };
  log.info("stack found", { workers: found.workers, gapMs: found.env.intervalMs, concurrency: found.env.concurrency, testSiteLatencyMs: found.env.latencyMs, containers: foundWorkers.map((c) => c.name).join(" ") });

  const configured: StackEnv = { intervalMs: options.intervalMs ?? found.env.intervalMs, concurrency: found.env.concurrency, latencyMs: options.latencyMs };
  const conditions: Array<{ kind: RunKind; env: StackEnv }> = [{ kind: "configured", env: configured }];
  if (options.looseIntervalMs > 0) conditions.push({ kind: "loose", env: { ...configured, intervalMs: options.looseIntervalMs } });
  const planned = (options.skipWarmup ? 0 : 1) + options.repeats * conditions.length * options.workers.length;
  log.info("benchmark plan", {
    workers: options.workers.join(","),
    repeats: options.repeats,
    conditions: conditions.map((c) => `${c.kind}=${c.env.intervalMs}ms`).join(" "),
    latencyMs: options.latencyMs,
    maxPages: options.maxPages,
    maxDepth: options.maxDepth,
    runs: planned,
    warmup: !options.skipWarmup,
    out: options.out,
  });

  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const queue = createCrawlQueue(redis);
  const bench = new Bench(redis, queue, options);
  const runs: BenchRun[] = [];
  try {
    await bench.assertQueueIdle();
    await bench.setTestSite(configured);

    if (!options.skipWarmup) {
      const n = Math.max(...options.workers);
      await bench.setWorkers(n, configured, true);
      runs.push(await bench.run(runs.length + 1, "warmup", 0, n, configured));
      writeResults(options.out, runs);
    }
    for (let repeat = 1; repeat <= options.repeats; repeat++) {
      for (const condition of conditions) {
        let first = true;
        for (const n of options.workers) {
          await bench.setWorkers(n, condition.env, first);
          first = false;
          runs.push(await bench.run(runs.length + 1, condition.kind, repeat, n, condition.env));
          writeResults(options.out, runs);
        }
      }
    }
    printTable(runs);
    log.info("benchmark finished", { runs: runs.length });
  } finally {
    // 6. Back to how the stack was found, whatever happened above.
    log.info("restoring the stack", { workers: found.workers, gapMs: found.env.intervalMs, concurrency: found.env.concurrency, testSiteLatencyMs: found.env.latencyMs });
    try {
      await bench.setTestSite(found.env);
      await bench.setWorkers(found.workers, found.env, true);
    } finally {
      await queue.close();
      redis.disconnect();
    }
  }
}

main().catch((error: unknown) => {
  log.error("benchmark stopped with an error", { error });
  process.exitCode = 1;
});
