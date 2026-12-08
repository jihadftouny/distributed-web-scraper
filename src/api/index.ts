import { once } from "node:events";

import { QueueEvents } from "bullmq";
import { Redis } from "ioredis";

import { createCrawlServices } from "../crawler/services.js";
import { createModelQueue, MODEL_QUEUE, type ModelJobData, waitedJobId } from "../queue/modelQueue.js";
import { createCrawlQueue } from "../queue/crawlQueue.js";
import { startCrawl } from "../queue/startCrawl.js";
import { createLogger, setLogLevel } from "../shared/logger.js";
import { createApp } from "./app.js";
import { createAccounts } from "./auth.js";
import { HttpError } from "./http.js";
import { loadApiConfig, logSecretsOrigin } from "./config.js";

/**
 * The API process: settings, the crawl services (Postgres with its
 * migrations, Redis, robots.txt and the rate limit, the same as the CLI's),
 * the queue, the two accounts, then the Express app (app.ts).
 */

const log = createLogger("api");

async function main(): Promise<void> {
  const config = loadApiConfig();
  setLogLevel(config.LOG_LEVEL);
  // ADR-019: once, at start-up. A generated password is printed here and nowhere else.
  logSecretsOrigin(config, log);

  const services = await createCrawlServices(config);
  const pool = services.pool;
  if (!pool) throw new Error("the API needs Postgres (crawl services were made without a database)");
  // The queue shares the services' Redis connection: it only adds jobs and reads them, it never waits for one.
  const queue = createCrawlQueue(services.redis);
  const accounts = await createAccounts([
    { username: config.ADMIN_USERNAME, password: config.ADMIN_PASSWORD, role: "admin" },
    { username: config.VIEWER_USERNAME, password: config.VIEWER_PASSWORD, role: "viewer" },
  ]);

  // Phase 2: questions run as model jobs on the workers; the request waits
  // for the result (QueueEvents needs a connection of its own: it blocks).
  const modelQueue = createModelQueue(services.redis);
  const eventsConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const modelEvents = new QueueEvents(MODEL_QUEUE, { connection: eventsConnection });
  const MODEL_JOB_WAIT_MS = 120_000;
  const runModelJob = async (data: ModelJobData): Promise<unknown> => {
    const text = "question" in data ? data.question : data.kind;
    const job = await modelQueue.add(data.kind, data, { jobId: waitedJobId(data.kind, text), attempts: 3, removeOnComplete: { age: 3600 } });
    const startedAt = Date.now();
    try {
      const result = await job.waitUntilFinished(modelEvents, MODEL_JOB_WAIT_MS);
      log.info("model job answered", { jobId: job.id, kind: data.kind, ms: Date.now() - startedAt });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn("model job did not answer", { jobId: job.id, kind: data.kind, ms: Date.now() - startedAt, error: message });
      if (/timed out/i.test(message)) throw new HttpError(504, `no worker answered within ${MODEL_JOB_WAIT_MS / 1000} s (is a worker with model settings running?)`);
      throw new HttpError(502, `the model job failed: ${message.slice(0, 200)}`);
    }
  };

  const app = createApp({
    pool,
    redis: services.redis,
    queue,
    accounts,
    jwtSecret: config.JWT_SECRET,
    cookieSecure: config.COOKIE_SECURE,
    startCrawl: (site, limits, options) => startCrawl(services, queue, site, limits, options),
    runModelJob,
  });
  const server = app.listen(config.PORT, "0.0.0.0");
  await once(server, "listening");
  log.info("listening", { port: config.PORT, docs: "/docs", cookieSecure: config.COOKIE_SECURE });

  const shutdown = async (signal: string): Promise<void> => {
    log.info("stopping: finishing the requests in flight", { signal });
    server.close();
    await once(server, "close");
    await queue.close();
    await modelEvents.close();
    await modelQueue.close();
    eventsConnection.disconnect();
    await services.close();
    log.info("stopped");
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void shutdown(signal));
}

main().catch((error: unknown) => {
  log.error("could not start", { error, stack: error instanceof Error ? error.stack : undefined });
  process.exit(1);
});
