import { hostname } from "node:os";

import { UnrecoverableError, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";

import { decideRetry } from "../crawler/backoff.js";
import { crawlOne, newCrawlStats } from "../crawler/crawler.js";
import { failureInfoOf } from "../crawler/retry.js";
import { contextFor, createCrawlServices } from "../crawler/services.js";
import { getSite } from "../crawler/sites/index.js";
import { createCrawlQueue, CRAWL_QUEUE, crawlKeys, loadCrawlInfo, type CrawlInfo, type CrawlJobData } from "../queue/crawlQueue.js";
import { RedisFrontier } from "../queue/redisFrontier.js";
import { recordNewVersion } from "../queue/changeRate.js";
import { loadConfig } from "../shared/config.js";
import { createLogger, setLogLevel } from "../shared/logger.js";
import { createChatModel, createEmbeddingModel, createExtractBatchModel, createExtractModel, createJudgeModel, extractModelName, modelSettings, modelsConfigured } from "../models/index.js";
import { addVersionToPending, graphOnIndexMode, PENDING_RATE_PER_TEXT, pendingThreshold, reextractPending } from "../graph/pending.js";
import type { ChatModel, EmbeddingModel } from "../models/types.js";
import { createModelQueue, enqueueExtractJobs, enqueueIndexJobs, MODEL_QUEUE, type ModelJobData } from "../queue/modelQueue.js";
import { INDEXED_SITES } from "../rag/current.js";
import { processModelJob, RetryModelJobLater } from "./modelJobs.js";
import { modelWorkerConcurrency, workerSettings } from "./settings.js";

/**
 * A crawl worker: one container, taking jobs (one URL each) from the queue
 * and running crawlOne() on them. Stateless: everything it needs is in
 * Redis and Postgres, so any number of copies can run
 * (docker compose up --scale worker=4), and any of them can take over a job.
 */

const log = createLogger("worker");
const config = loadConfig();
setLogLevel(config.LOG_LEVEL);

/**
 * The ack and visibility timeout, BullMQ's way. Taking a job locks it for
 * LOCK_MS; the worker renews the lock every LOCK_MS / 2 while it works.
 * Finishing the job is the "ack". A worker that dies stops renewing; once the
 * lock runs out, the stalled-job check (every STALLED_CHECK_MS, run by the
 * other workers) puts the job back in the queue for someone else.
 *
 * - 30 s lock: long enough that a busy event loop never misses a renewal
 *   (renewals are every 15 s), short enough that a killed worker's job is back
 *   within about 30 to 45 s. A Stanford page that takes 3 minutes is fine: the
 *   lock is renewed while it runs.
 * - A job may stall twice; the third time it fails for good. A page that kills
 *   its worker every time (say, it crashes the browser) shouldn't loop forever.
 * Both times can be set from the environment (settings.ts); only the throwaway
 * test stack shortens them, so its kill test recovers in seconds.
 */
const settings = workerSettings();
const LOCK_MS = settings.lockMs;
const STALLED_CHECK_MS = settings.stalledCheckMs;
const MAX_STALLED = settings.maxStalled;
const CONCURRENCY = settings.concurrency;
const NAME = hostname();

/** Thrown to the queue when a job should run again later; carries the delay decideRetry() chose. */
class RetryLater extends Error {
  constructor(
    readonly retryDelayMs: number,
    reason: string,
  ) {
    super(reason);
    this.name = "RetryLater";
  }
}

const services = await createCrawlServices(config);
// BullMQ needs connections that retry forever (maxRetriesPerRequest: null):
// a worker should wait out a Redis restart, not crash.
const queueConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
const workerConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
const queue = createCrawlQueue(queueConnection);
const stats = newCrawlStats();
const crawls = new Map<string, CrawlInfo>();

async function crawlInfo(crawlId: string): Promise<CrawlInfo | null> {
  const cached = crawls.get(crawlId);
  if (cached) return cached;
  const info = await loadCrawlInfo(services.redis, crawlId);
  if (info) crawls.set(crawlId, info);
  return info;
}

async function markFailed(job: Job<CrawlJobData>, reason: string): Promise<void> {
  await services.redis.sadd(crawlKeys(job.data.crawlId).failed, job.data.url);
  log.warn("job failed for good", { jobId: job.id, url: job.data.url, attempts: job.attemptsMade + 1, reason });
}

async function processJob(job: Job<CrawlJobData>): Promise<void> {
  const { crawlId, siteId, url, depth } = job.data;
  // attemptsStarted counts every start, including restarts after a dead worker;
  // attemptsMade only counts failed attempts.
  const recovering = job.attemptsStarted > 1;
  log.info("job started", { jobId: job.id, url, depth, attempt: job.attemptsMade + 1, started: job.attemptsStarted, recovering });

  const crawl = await crawlInfo(crawlId);
  const site = getSite(siteId);
  if (!crawl || !site) {
    const reason = !crawl ? `crawl ${crawlId} not found in Redis` : `unknown site ${siteId}`;
    await markFailed(job, reason);
    throw new UnrecoverableError(reason);
  }

  const frontier = new RedisFrontier(services.redis, queue, crawl, { recovering });
  // ADR-018: the crawl's mode decides whether the saved ETag / Last-Modified go out (crawlOne logs which).
  const ctx = contextFor(services, site, frontier, stats, crawl.mode);
  ctx.onNewVersion = async (site, documentKey, version) => {
    // Decision C3: how many pages change per crawl, before a re-read schedule is chosen.
    await recordNewVersion(services.redis, crawlId, site, documentKey, version);
    await queueReindex(site, documentKey, version);
  };
  log.debug("crawl settings for this job", { jobId: job.id, url, crawlMode: crawl.mode, maxPages: crawl.maxPages, maxDepth: crawl.maxDepth });
  try {
    await crawlOne({ url, depth }, ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const info = failureInfoOf(error);
    if (info === null) {
      // A bug, not the site: retrying would only repeat it.
      log.error("unexpected error", { jobId: job.id, url, error, stack: error instanceof Error ? error.stack : undefined });
      await markFailed(job, `unexpected error: ${message}`);
      throw new UnrecoverableError(`unexpected error: ${message}`);
    }
    const decision = decideRetry(info, job.attemptsMade + 1, ctx.retryPolicy);
    if (!decision.retry) {
      await markFailed(job, decision.reason);
      throw new UnrecoverableError(`${decision.reason} (last error: ${message})`);
    }
    log.info("will retry", { jobId: job.id, url, reason: decision.reason });
    throw new RetryLater(decision.delayMs, `${decision.reason} (last error: ${message})`);
  }
  // A set: if this job runs again (its worker died just after this line), the URL is still counted once.
  await services.redis.sadd(crawlKeys(crawlId).done, url);
  log.info("job done", { jobId: job.id, url });
}

const worker = new Worker<CrawlJobData>(CRAWL_QUEUE, processJob, {
  connection: workerConnection,
  name: NAME,
  concurrency: CONCURRENCY,
  lockDuration: LOCK_MS,
  stalledInterval: STALLED_CHECK_MS,
  maxStalledCount: MAX_STALLED,
  settings: {
    // The "decided" backoff: the delay decideRetry() put on the error.
    backoffStrategy: (_attemptsMade, _type, err) => (err instanceof RetryLater ? err.retryDelayMs : 1_000),
  },
});

worker.on("ready", () => log.info("waiting for jobs", { name: NAME, concurrency: CONCURRENCY, lockMs: LOCK_MS, stalledCheckMs: STALLED_CHECK_MS, maxStalled: MAX_STALLED }));
worker.on("stalled", (jobId) => log.warn("job stalled (its worker stopped renewing the lock); back in the queue", { jobId }));
worker.on("failed", (job, error) => {
  if (!job) return;
  const final = error.name === "UnrecoverableError" || job.attemptsMade >= (job.opts.attempts ?? 1) || /stalled more than/i.test(error.message);
  if (final) {
    // Also covers a job that stalled too often: its processor never ran to the end. SADD makes repeats harmless.
    void services.redis.sadd(crawlKeys(job.data.crawlId).failed, job.data.url);
  }
});
worker.on("error", (error) => log.error("worker error", { error }));

// ---- Phase 2: the model queue (indexing and answers), on the same workers ----
const models = modelSettings();
const indexingOn = modelsConfigured(models);
const modelQueueConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
const modelWorkerConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
const modelQueue = createModelQueue(modelQueueConnection);
let embedder: EmbeddingModel | undefined;
let chat: ChatModel | undefined;
let judge: ChatModel | undefined;
let extractChat: ChatModel | undefined;
/**
 * The graph after indexing (Part C's updates: a page's new version is
 * re-extracted), GRAPH_ON_INDEX (graph/pending.ts):
 *   pending (default, decision C3, Dec 9): the old version's facts go at
 *     once, the re-read joins the waiting list, sent as one batch by
 *     `npm run graph -- reextract-pending` (or automatically at
 *     GRAPH_PENDING_THRESHOLD pages, off by default);
 *   immediate ("true"): the Dec 8 behaviour, an extraction job per chunk;
 *   off ("false"): nothing until `npm run graph`.
 */
const graphOnIndex = graphOnIndexMode(process.env.GRAPH_ON_INDEX);
const graphPendingThreshold = pendingThreshold(process.env.GRAPH_PENDING_THRESHOLD);
/** The threshold's automatic send: the same function as the command, capped like it (GRAPH_PENDING_MAX_USD, default $1). */
async function sendPendingList(): Promise<void> {
  const label = `pending-auto-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  await reextractPending(services.pool!, {
    model: extractModelName(models),
    promptVersion: models.GEMINI_EXTRACT_PROMPT,
    thinking: models.GEMINI_EXTRACT_THINKING,
    batch: createExtractBatchModel(models),
    label,
    ratePerText: PENDING_RATE_PER_TEXT,
    maxUsd: Number(process.env.GRAPH_PENDING_MAX_USD ?? "1"),
    dir: "logs/batch",
  });
}

/** A crawled document got a new version: queue its index jobs (both settings). Only the sites Phase 2 answers from, and only when a model is configured. */
async function queueReindex(siteId: string, documentKey: string, version: number): Promise<void> {
  if (!indexingOn || !(INDEXED_SITES as readonly string[]).includes(siteId) || !services.pool) return;
  const { rows } = await services.pool.query<{ id: string }>("SELECT id FROM versions WHERE site = $1 AND document_key = $2 AND version = $3", [siteId, documentKey, version]);
  if (!rows[0]) return;
  const added = await enqueueIndexJobs(modelQueue, [rows[0].id]);
  log.info("re-index queued for the new version", { site: siteId, key: documentKey, version, versionId: rows[0].id, jobs: added });
}

const modelWorker = new Worker<ModelJobData>(
  MODEL_QUEUE,
  (job) =>
    processModelJob(job, {
      pool: services.pool!,
      embedder: () => (embedder ??= createEmbeddingModel(models)),
      chat: () => (chat ??= createChatModel(models)),
      judge: () => (judge ??= createJudgeModel(models)),
      extractChat: () => (extractChat ??= createExtractModel(models)),
      queueExtraction: graphOnIndex === "immediate" ? (chunkIds) => enqueueExtractJobs(modelQueue, chunkIds) : undefined,
      addToPending: graphOnIndex === "pending" ? (versionId) => addVersionToPending(services.pool!, versionId) : undefined,
      pendingThreshold: graphPendingThreshold,
      sendPending: graphPendingThreshold ? sendPendingList : undefined,
      extractThinking: models.GEMINI_EXTRACT_THINKING,
      extractPrompt: models.GEMINI_EXTRACT_PROMPT,
    }),
  {
    connection: modelWorkerConnection,
    name: NAME,
    concurrency: modelWorkerConcurrency(),
    lockDuration: LOCK_MS,
    stalledInterval: STALLED_CHECK_MS,
    maxStalledCount: MAX_STALLED,
    settings: { backoffStrategy: (_attemptsMade, _type, err) => (err instanceof RetryModelJobLater ? err.retryDelayMs : 1_000) },
  },
);
modelWorker.on("ready", () =>
  log.info("waiting for model jobs", { queue: MODEL_QUEUE, concurrency: modelWorkerConcurrency(), embeddingProvider: models.EMBEDDING_PROVIDER, chatProvider: models.MODEL_PROVIDER, chatModel: models.GEMINI_CHAT_MODEL, extractModel: models.GEMINI_EXTRACT_MODEL ?? models.GEMINI_CHAT_MODEL, extractPrompt: models.GEMINI_EXTRACT_PROMPT, indexOnCrawl: indexingOn, graphOnIndex, graphPendingThreshold: graphPendingThreshold ?? "off" }),
);
modelWorker.on("error", (error) => log.error("model worker error", { error }));

async function shutdown(signal: string): Promise<void> {
  log.info("stopping: finishing active jobs first", { signal });
  await worker.close();
  await modelWorker.close();
  await queue.close();
  await modelQueue.close();
  modelQueueConnection.disconnect();
  modelWorkerConnection.disconnect();
  await services.close();
  queueConnection.disconnect();
  workerConnection.disconnect();
  log.info("stopped", { ...stats });
  process.exit(0);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void shutdown(signal));
