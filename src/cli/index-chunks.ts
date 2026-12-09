import { parseArgs } from "node:util";

import { Redis } from "ioredis";

import { createEmbeddingModel, modelSettings } from "../models/index.js";
import { PRICES_PER_MILLION } from "../models/pricing.js";
import { createModelQueue, enqueueIndexJobs } from "../queue/modelQueue.js";
import type { ChunkSetting } from "../rag/chunk.js";
import { INDEXED_SITES } from "../rag/current.js";
import { estimateIndexing, versionsToIndex } from "../rag/indexer.js";
import { loadConfig } from "../shared/config.js";
import { createPool, runMigrations } from "../shared/db.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * Indexing, as queued jobs (the workers chunk and embed; this tool only plans,
 * queues and watches):
 *
 *   npm run index -- [--sites aub,stanford,yale] [--settings 1,2] [--limit N]
 *                    [--max-cost 3] [--estimate-only]
 *
 *   1. the estimate: every current version chunked here, the cache read, and
 *      the tokens still to embed priced (no model call); logged;
 *   2. stops if the estimate is over --max-cost dollars (default 3);
 *   3. one index job per version and setting not indexed yet (--limit: the
 *      first N versions only, for a sample run);
 *   4. waits until the queue is empty, logging progress and the real cost
 *      so far (from model_calls) every 5 seconds.
 */

const log = createLogger("index-cli");
const USAGE = "Usage: npm run index -- [--sites aub,stanford,yale] [--settings 1,2] [--limit N] [--max-cost 3] [--estimate-only]";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      sites: { type: "string", default: INDEXED_SITES.join(",") },
      settings: { type: "string", default: "1,2" },
      limit: { type: "string" },
      "max-cost": { type: "string", default: "3" },
      "estimate-only": { type: "boolean", default: false },
    },
  });
  const sites = values.sites.split(",").map((s) => s.trim()).filter(Boolean);
  const settings = values.settings.split(",").map((s) => Number(s.trim())) as ChunkSetting[];
  if (settings.some((s) => s !== 1 && s !== 2)) throw new Error(`--settings takes 1, 2 or 1,2.\n${USAGE}`);
  const limit = values.limit ? Number(values.limit) : undefined;
  const maxCost = Number(values["max-cost"]);
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);
  const models = modelSettings();
  log.info("index command", { sites: sites.join(","), settings: settings.join(","), limit, maxCost, embeddingProvider: models.EMBEDDING_PROVIDER });

  const pool = createPool(config.DATABASE_URL);
  const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const queue = createModelQueue(connection);
  try {
    await runMigrations(pool);
    const embedder = createEmbeddingModel(models);
    const price = PRICES_PER_MILLION[embedder.model]?.input ?? 0;
    const startedAt = new Date();
    const estimate = await estimateIndexing(pool, embedder.model, sites, settings, price);
    log.info("estimate (whole set, before --limit)", { tokensToEmbed: estimate.tokensToEmbed, costUsd: estimate.costUsd.toFixed(4), maxCost });
    if (values["estimate-only"]) return;
    if (estimate.costUsd > maxCost) {
      log.warn("estimate over --max-cost: nothing queued", { costUsd: estimate.costUsd.toFixed(4), maxCost });
      process.exitCode = 2;
      return;
    }

    let queued = 0;
    for (const setting of settings) {
      const ids = await versionsToIndex(pool, sites, setting, limit);
      queued += await enqueueIndexJobs(queue, ids, [setting]);
      log.info("index jobs queued", { setting, versions: ids.length });
    }
    if (queued === 0) {
      log.info("nothing to index: every current version already has its chunks");
      return;
    }

    for (;;) {
      await new Promise((r) => setTimeout(r, 5_000));
      const counts = await queue.getJobCounts("waiting", "active", "delayed", "prioritized", "failed");
      const spent = await pool.query<{ cost: string | null; calls: string }>("SELECT sum(cost_usd) AS cost, count(*) AS calls FROM model_calls WHERE at >= $1 AND purpose = 'index'", [startedAt]);
      const left = (counts.waiting ?? 0) + (counts.active ?? 0) + (counts.delayed ?? 0) + (counts.prioritized ?? 0);
      log.info("progress", { left, failed: counts.failed ?? 0, calls: spent.rows[0]!.calls, costUsd: Number(spent.rows[0]!.cost ?? 0).toFixed(4) });
      if (left === 0) break;
    }
    const totals = await pool.query<{ setting: number; chunks: string; tokens: string }>(
      "SELECT setting, count(*) AS chunks, sum(token_count) AS tokens FROM chunks GROUP BY setting ORDER BY setting",
    );
    const spent = await pool.query<{ cost: string | null; tokens: string | null }>("SELECT sum(cost_usd) AS cost, sum(input_tokens) AS tokens FROM model_calls WHERE at >= $1 AND purpose = 'index'", [startedAt]);
    for (const row of totals.rows) log.info("chunks stored", { setting: row.setting, chunks: row.chunks, tokens: row.tokens });
    log.info("index run finished", { embeddedTokens: spent.rows[0]!.tokens ?? 0, costUsd: Number(spent.rows[0]!.cost ?? 0).toFixed(4), minutes: ((Date.now() - startedAt.getTime()) / 60_000).toFixed(1) });
  } finally {
    await queue.close();
    connection.disconnect();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  log.error("index failed", { error, stack: error instanceof Error ? error.stack : undefined });
  process.exitCode = 1;
});
