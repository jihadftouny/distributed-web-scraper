import { Router } from "express";
import type { Redis } from "ioredis";

import { getSite } from "../../crawler/sites/index.js";
import { crawlProgress, crawlUrls, jobIdFor, loadCrawlInfo, recentCrawlIds } from "../../queue/crawlQueue.js";
import { deadLettersOf } from "../../queue/deadLetters.js";
import { createLogger } from "../../shared/logger.js";
import type { ApiDeps } from "../app.js";
import { authenticate, requireRole } from "../auth.js";
import { HttpError, parseInput } from "../http.js";
import { CrawlIdParams, CrawlQuery, CrawlsQuery, StartCrawlBody, type Crawl, type CrawlUrl } from "../schemas.js";

const log = createLogger("crawls");

/**
 * Crawls (ADR-014, ADR-015). A crawl lives in Redis: its settings, and the
 * sets of URLs admitted, done and failed. A failed URL's reason is on its
 * job in the queue (the dead-letter queue).
 */
export function crawlRoutes(deps: Pick<ApiDeps, "redis" | "queue" | "jwtSecret" | "startCrawl">): Router {
  const router = Router();
  const signedIn = authenticate(deps.jwtSecret);

  router.get("/crawls", signedIn, async (req, res) => {
    const { site, limit } = parseInput(CrawlsQuery, req.query, "query");
    const ids = await recentCrawlIds(deps.redis, { siteId: site, limit });
    const crawls = await Promise.all(ids.map((id) => readCrawl(deps.redis, id)));
    res.json({ items: crawls.filter((crawl) => crawl !== null) });
  });

  router.post("/crawls", signedIn, requireRole("admin"), async (req, res) => {
    const { site: siteId, maxPages, maxDepth, mode } = parseInput(StartCrawlBody, req.body, "body");
    const site = getSite(siteId);
    if (!site) throw new Error(`site ${siteId} passed the schema but isn't configured`); // the schema only lets configured sites through
    log.info("starting a crawl", { by: req.user!.username, site: siteId, maxPages, maxDepth, crawlMode: mode });
    const started = await deps.startCrawl(site, { maxPages, maxDepth }, { mode });
    const crawl = await readCrawl(deps.redis, started.crawl.id);
    res
      .status(201)
      .location(`/crawls/${started.crawl.id}`)
      .json({ crawl, queued: started.queued, refused: started.refused });
  });

  router.get("/crawls/:id", signedIn, async (req, res) => {
    const { id } = parseInput(CrawlIdParams, req.params, "path");
    const { result, limit } = parseInput(CrawlQuery, req.query, "query");
    const crawl = await readCrawl(deps.redis, id);
    if (!crawl) throw new HttpError(404, `no crawl ${id}`);

    const all = await crawlUrls(deps.redis, id);
    const selected = result === "all" ? all : all.filter((entry) => entry.result === result);
    const shown = selected.slice(0, limit);
    // The reasons, only for the failed URLs on this page: one job read each.
    const letters = await deadLettersOf(
      deps.queue,
      id,
      shown.filter((entry) => entry.result === "failed").map((entry) => entry.url),
    );
    const urls: CrawlUrl[] = shown.map((entry) => {
      const letter = letters.get(entry.url);
      return {
        url: entry.url,
        result: entry.result,
        jobId: jobIdFor(id, entry.url),
        reason: letter?.lastError ?? null,
        attempts: letter?.attempts ?? null,
        failedAt: letter?.failedAt ?? null,
      };
    });
    log.debug("crawl read", { crawlId: id, result, total: selected.length, shown: urls.length });
    res.json({ crawl, result, total: selected.length, urls });
  });

  return router;
}

/** A crawl's settings and progress; null if Redis has no such crawl. */
async function readCrawl(redis: Redis, id: string): Promise<Crawl | null> {
  const [info, progress] = await Promise.all([loadCrawlInfo(redis, id), crawlProgress(redis, id)]);
  return info ? { ...info, progress } : null;
}
