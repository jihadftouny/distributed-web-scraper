import type { BatchChatModel } from "../models/types.js";
import { CURRENT_VERSION_SQL } from "../rag/current.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { cacheOnlyModel, type JobRow, submitJob } from "./batch.js";
import { extractChunk, type ExtractThinking, GRAPH_SETTING, inTransaction } from "./pipeline.js";
import type { ExtractPromptVersion } from "./prompts.js";
import { loadCatalog } from "./resolve.js";
import { removeOldVersionEvidence } from "./store.js";

const log = createLogger("graph-pending");

/**
 * Decision C3 (Jihad, Dec 9, 2026): "automatic but batched, triggered by hand
 * for now". His words: "in my situation cost is the top priority... I would
 * go manual until proper data is collected on the update consistency of the
 * pages crawled."
 *
 * When a page gets a new version and its setting-1 chunks are indexed:
 *   1. at once, for free: the old versions' evidence for that document is
 *      removed and every edge and node no page supports any more is deleted
 *      (the brief's updates, Part C item 5);
 *   2. instead of queueing an extraction job per chunk (the earlier
 *      behaviour, still there as GRAPH_ON_INDEX=immediate), the new version's
 *      chunks join a waiting list (kg_pending, migration 013).
 * `npm run graph -- reextract-pending` sends the whole list as ONE Batch API
 * job through the existing batch code (half price): texts already in the
 * cache are written straight away with no call; only the others are sent.
 * After `batch-poll` has applied the answers, a second `reextract-pending`
 * writes them into the graph and empties the list. An optional threshold
 * (GRAPH_PENDING_THRESHOLD, off by default) sends it automatically when the
 * list reaches that many pages.
 */

/** The full graph's measured batch cost per text (Dec 8: $4.44 for 6,457 texts): the projection the send is capped by. */
export const PENDING_RATE_PER_TEXT = 0.00069;

/** What a new version's index job does for the graph (GRAPH_ON_INDEX). */
export type GraphOnIndex = "pending" | "immediate" | "off";

/**
 * GRAPH_ON_INDEX (pure): pending (the default since decision C3), immediate
 * (the Dec 8 behaviour: an extraction job per chunk; "true" means the same),
 * off ("false": nothing until `npm run graph`).
 */
export function graphOnIndexMode(raw: string | undefined): GraphOnIndex {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "pending") return "pending";
  if (value === "immediate" || value === "true") return "immediate";
  if (value === "off" || value === "false") return "off";
  throw new Error(`GRAPH_ON_INDEX is pending, immediate or off, not "${raw}"`);
}

/** GRAPH_PENDING_THRESHOLD (pure): a number of pages, or null (off, the default). */
export function pendingThreshold(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "" || raw.trim() === "0" || raw.trim().toLowerCase() === "off") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`GRAPH_PENDING_THRESHOLD is a whole number of pages (or off), not "${raw}"`);
  return n;
}

export interface PendingAdded {
  versionId: string;
  oldEvidenceRemoved: number;
  edgesDeleted: number;
  nodesDeleted: number;
  chunksAdded: number;
  pagesWaiting: number;
  chunksWaiting: number;
}

/** How many pages (documents) and chunks wait. */
export async function pendingCounts(pool: Pick<Pool, "query">): Promise<{ pages: number; chunks: number }> {
  const { rows } = await pool.query<{ pages: string; chunks: string }>("SELECT count(DISTINCT (site, document_key)) AS pages, count(*) AS chunks FROM kg_pending");
  return { pages: Number(rows[0]!.pages), chunks: Number(rows[0]!.chunks) };
}

/**
 * A new version was indexed (step 1 and 2 above), in one transaction: the
 * old evidence out, the dead edges and nodes deleted, the chunks on the list.
 * No model call, no job. Safe to run twice.
 */
export async function addVersionToPending(pool: Pool, versionId: string): Promise<PendingAdded> {
  const startedAt = Date.now();
  const out = await inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ site: string; document_key: string; version: number }>("SELECT site, document_key, version FROM versions WHERE id = $1", [versionId]);
    const v = rows[0];
    if (!v) throw new Error(`version ${versionId} not found`);
    const removed = await removeOldVersionEvidence(client, v.site, v.document_key, v.version);
    const added = await client.query(
      `INSERT INTO kg_pending (chunk_id, version_id, site, document_key, version, content_hash)
       SELECT c.id, c.version_id, $2, $3, $4, c.content_hash FROM chunks c WHERE c.version_id = $1 AND c.setting = $5
       ON CONFLICT (chunk_id) DO NOTHING`,
      [versionId, v.site, v.document_key, v.version, GRAPH_SETTING],
    );
    const counts = await pendingCounts(client);
    return { versionId, ...removed, chunksAdded: added.rowCount ?? 0, pagesWaiting: counts.pages, chunksWaiting: counts.chunks, site: v.site, key: v.document_key, version: v.version };
  });
  log.info("new version: old facts removed, re-read put on the waiting list", { ...out, ms: Date.now() - startedAt });
  const { site: _s, key: _k, version: _v, ...result } = out;
  void _s;
  void _k;
  void _v;
  return result;
}

export interface ReextractSummary {
  waiting: number;
  dropped: number;
  writtenFromCache: number;
  textsToSend: number;
  alreadyInBatch: number;
  job: Pick<JobRow, "display_name" | "state" | "batch_name"> | null;
  projectedUsd: number;
  refused: string | null;
  ms: number;
}

export interface ReextractOptions {
  model: string;
  promptVersion: ExtractPromptVersion;
  thinking: ExtractThinking;
  /** The batch model; null for a dry run (nothing is sent). */
  batch: BatchChatModel | null;
  /** The job's display name (unique). */
  label: string;
  /** Batch price per text used for the projection (the full graph's measured $0.00069). */
  ratePerText: number;
  /** Refuse to send when the projection is above this. */
  maxUsd: number;
  /** Where the request file is kept. */
  dir: string;
}

/**
 * `npm run graph -- reextract-pending`: the waiting list, handled in one go.
 *   1. chunks no longer current (a newer version came) leave the list;
 *   2. chunks whose text is cached for this model and prompt are written into
 *      the graph now, with a model that refuses to be called, and leave it;
 *   3. the other texts, minus those already in a live batch job, go out as
 *      ONE Batch API job (submitJob, the existing path), unless the projected
 *      cost passes maxUsd; their rows stay on the list, marked with the job,
 *      until a later run finds them cached (after `batch-poll`) and writes them.
 */
export async function reextractPending(pool: Pool, o: ReextractOptions): Promise<ReextractSummary> {
  const startedAt = Date.now();
  const dropped = await pool.query(
    `DELETE FROM kg_pending p USING chunks c JOIN versions v ON v.id = c.version_id
      WHERE p.chunk_id = c.id AND NOT (${CURRENT_VERSION_SQL})`,
  );
  const { rows } = await pool.query<{ chunk_id: string; content_hash: string; token_count: number; cached: boolean; in_batch: boolean }>(
    `SELECT p.chunk_id, p.content_hash, c.token_count,
            EXISTS (SELECT 1 FROM kg_extractions k WHERE k.content_hash = p.content_hash AND k.model = $1 AND k.prompt_version = $2) AS cached,
            EXISTS (SELECT 1 FROM kg_batch_items i JOIN kg_batch_jobs j ON j.id = i.job_id
                     WHERE i.content_hash = p.content_hash AND j.model = $1 AND j.prompt_version = $2 AND i.mode = 'ingest'
                       AND i.state = 'pending' AND j.state IN ('building', 'uploaded', 'submitted', 'succeeded')) AS in_batch
       FROM kg_pending p JOIN chunks c ON c.id = p.chunk_id ORDER BY p.chunk_id`,
    [o.model, o.promptVersion],
  );
  log.info("waiting list read", { waiting: rows.length, droppedNotCurrent: dropped.rowCount ?? 0, cached: rows.filter((r) => r.cached).length, inLiveBatch: rows.filter((r) => !r.cached && r.in_batch).length });

  // 2. Cached texts: written now, free.
  const catalog = await loadCatalog(pool);
  const chat = cacheOnlyModel(o.model);
  let writtenFromCache = 0;
  for (const r of rows.filter((x) => x.cached)) {
    const result = await extractChunk(pool, chat, r.chunk_id, catalog, o.thinking, o.promptVersion);
    await pool.query("DELETE FROM kg_pending WHERE chunk_id = $1", [r.chunk_id]);
    if (result.outcome === "extracted") writtenFromCache++;
  }

  // 3. The rest: one batch job, one request per distinct text.
  const texts = new Map<string, { contentHash: string; chunkId: string; estInputTokens: number; mode: "ingest" }>();
  for (const r of rows.filter((x) => !x.cached && !x.in_batch)) {
    if (!texts.has(r.content_hash)) texts.set(r.content_hash, { contentHash: r.content_hash, chunkId: r.chunk_id, estInputTokens: 709 + Math.round(0.797 * r.token_count), mode: "ingest" });
  }
  const projectedUsd = texts.size * o.ratePerText;
  const summary: ReextractSummary = {
    waiting: rows.length,
    dropped: dropped.rowCount ?? 0,
    writtenFromCache,
    textsToSend: texts.size,
    alreadyInBatch: rows.filter((r) => !r.cached && r.in_batch).length,
    job: null,
    projectedUsd,
    refused: null,
    ms: 0,
  };
  if (texts.size === 0) {
    log.info("nothing to send: every waiting text is cached or already in a live batch job");
  } else if (!o.batch) {
    summary.refused = "dry run: nothing sent";
    log.info("dry run: the batch job that would be sent", { texts: texts.size, projectedUsd: projectedUsd.toFixed(4) });
  } else if (projectedUsd > o.maxUsd) {
    summary.refused = `projected $${projectedUsd.toFixed(4)} is above --max-usd ${o.maxUsd}`;
    log.warn("waiting list not sent: over the spending cap", { texts: texts.size, projectedUsd: projectedUsd.toFixed(4), maxUsd: o.maxUsd });
  } else {
    const job = await submitJob(pool, o.batch, { displayName: o.label, texts: [...texts.values()], promptVersion: o.promptVersion, thinking: o.thinking, projectedUsd, dir: o.dir });
    await pool.query("UPDATE kg_pending SET sent_job = $1, sent_at = now() WHERE content_hash = ANY($2::text[]) AND sent_job IS NULL", [o.label, [...texts.keys()]]);
    summary.job = { display_name: job.display_name, state: job.state, batch_name: job.batch_name };
    log.info("waiting list sent as one batch job", { label: o.label, texts: texts.size, state: job.state, name: job.batch_name, projectedUsd: projectedUsd.toFixed(4) });
  }
  summary.ms = Date.now() - startedAt;
  log.info("reextract-pending done", { waiting: summary.waiting, dropped: summary.dropped, writtenFromCache, textsToSend: summary.textsToSend, alreadyInBatch: summary.alreadyInBatch, job: summary.job?.display_name ?? "none", refused: summary.refused ?? "no", projectedUsd: projectedUsd.toFixed(4), ms: summary.ms });
  return summary;
}
