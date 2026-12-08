import type { Queue } from "bullmq";
import cookieParser from "cookie-parser";
import express, { type Express } from "express";
import type { Redis } from "ioredis";
import swaggerUi from "swagger-ui-express";

import type { SiteConfig } from "../crawler/types.js";
import type { CrawlJobData } from "../queue/crawlQueue.js";
import type { ModelJobData } from "../queue/modelQueue.js";
import type { CrawlLimits, StartCrawlOptions, StartedCrawl } from "../queue/startCrawl.js";
import type { Pool } from "../shared/db.js";
import type { Accounts } from "./auth.js";
import { errorHandler, notFound, requestLog } from "./http.js";
import { buildOpenApiDocument } from "./openapi.js";
import { authRoutes } from "./routes/auth.js";
import { crawlRoutes } from "./routes/crawls.js";
import { documentRoutes } from "./routes/documents.js";
import { dlqRoutes } from "./routes/dlq.js";
import { healthRoutes } from "./routes/health.js";
import { ragRoutes } from "./routes/rag.js";
import { searchRoutes } from "./routes/search.js";
import { siteRoutes } from "./routes/sites.js";

/** What the API is built from: passed in, so the tests build it on their own queue with a fake crawl starter. */
export interface ApiDeps {
  pool: Pool;
  redis: Redis;
  queue: Queue<CrawlJobData>;
  accounts: Accounts;
  jwtSecret: string;
  /** Send the login cookie over HTTPS only. */
  cookieSecure: boolean;
  /** POST /crawls. In the running API: startCrawl() with the process's crawl services, the same as `npm run crawl`. */
  startCrawl(site: SiteConfig, limits: CrawlLimits, options: StartCrawlOptions): Promise<StartedCrawl>;
  /**
   * Phase 2: runs one model job (ask, search) on the workers and waits for
   * its result (index.ts: the model queue). Missing: those endpoints answer 503.
   */
  runModelJob?(data: ModelJobData): Promise<unknown>;
}

/**
 * The Express app (ADR-011). Order matters: the request log first (it sees
 * every answer), then the body and cookie parsers, then the routes (each one
 * names its own guards: authenticate, and requireRole("admin") where only an
 * admin may), then the docs, then JSON 404s and the error handler last.
 */
export function createApp(deps: ApiDeps): Express {
  const app = express();
  app.disable("x-powered-by"); // don't advertise the framework

  app.use(requestLog());
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());

  app.use(healthRoutes(deps));
  app.use(authRoutes(deps));
  app.use(siteRoutes(deps));
  app.use(crawlRoutes(deps));
  app.use(documentRoutes(deps));
  app.use(ragRoutes(deps));
  app.use(searchRoutes(deps));
  app.use(dlqRoutes(deps));

  // The documentation, public like /health: it describes the API and holds no data.
  const openApi = buildOpenApiDocument();
  app.get("/openapi.json", (_req, res) => {
    res.json(openApi);
  });
  app.use("/docs", swaggerUi.serve, swaggerUi.setup(openApi, { customSiteTitle: "Course crawler API" }));

  app.use(notFound());
  app.use(errorHandler());
  return app;
}
