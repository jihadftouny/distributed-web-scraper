import { parseArgs } from "node:util";

import { Redis } from "ioredis";

import { createCrawlQueue } from "../queue/crawlQueue.js";
import { listDeadLetters, retryDeadLetter } from "../queue/deadLetters.js";
import { loadConfig } from "../shared/config.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * The dead-letter queue from the command line (the API's GET /dlq and
 * POST /dlq/:id/retry call the same two functions).
 *
 *   npm run dlq -- list [--crawl <id>]
 *   npm run dlq -- retry <jobId>
 *   npm run dlq -- retry --all [--crawl <id>]
 */

const log = createLogger("dlq-cli");
const USAGE = "Usage: npm run dlq -- list [--crawl <id>] | retry <jobId> | retry --all [--crawl <id>]";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { crawl: { type: "string" }, all: { type: "boolean", default: false } },
  });
  const [command, jobId] = positionals;
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const queue = createCrawlQueue(redis);
  try {
    if (command === "list") {
      const letters = await listDeadLetters(queue, values.crawl);
      if (letters.length === 0) console.log("The dead-letter queue is empty.");
      for (const l of letters) {
        console.log(`${l.jobId}  ${l.url}\n    attempts: ${l.attempts}   failed at: ${l.failedAt}\n    last error: ${l.lastError}`);
      }
      return;
    }
    if (command === "retry") {
      const ids = values.all ? (await listDeadLetters(queue, values.crawl)).map((l) => l.jobId) : jobId ? [jobId] : [];
      if (ids.length === 0) throw new Error(`Nothing to retry.\n${USAGE}`);
      let retried = 0;
      for (const id of ids) if ((await retryDeadLetter(queue, redis, id)).outcome === "retried") retried++;
      console.log(`Sent ${retried} of ${ids.length} job(s) back to the queue.`);
      return;
    }
    throw new Error(USAGE);
  } finally {
    await queue.close();
    redis.disconnect();
  }
}

main().catch((error: unknown) => {
  log.error("stopped with an error", { error });
  process.exitCode = 1;
});
