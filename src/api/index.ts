import { once } from "node:events";

import { createCrawlServices } from "../crawler/services.js";
import { createCrawlQueue } from "../queue/crawlQueue.js";
import { startCrawl } from "../queue/startCrawl.js";
import { createLogger, setLogLevel } from "../shared/logger.js";
import { createApp } from "./app.js";
import { createAccounts } from "./auth.js";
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

  const app = createApp({
    pool,
    redis: services.redis,
    queue,
    accounts,
    jwtSecret: config.JWT_SECRET,
    cookieSecure: config.COOKIE_SECURE,
    startCrawl: (site, limits, options) => startCrawl(services, queue, site, limits, options),
  });
  const server = app.listen(config.PORT, "0.0.0.0");
  await once(server, "listening");
  log.info("listening", { port: config.PORT, docs: "/docs", cookieSecure: config.COOKIE_SECURE });

  const shutdown = async (signal: string): Promise<void> => {
    log.info("stopping: finishing the requests in flight", { signal });
    server.close();
    await once(server, "close");
    await queue.close();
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
