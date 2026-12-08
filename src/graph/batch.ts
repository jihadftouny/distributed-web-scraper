import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { BatchChatModel, BatchResult, ChatModel, ChatRequest, ModelUsage } from "../models/types.js";
import { recordUsage } from "../rag/indexer.js";
import { CURRENT_VERSION_SQL } from "../rag/current.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { validateExtraction } from "./extract.js";
import { extractChunk, extractRequest, type ExtractThinking, GRAPH_SETTING, inTransaction, loadChunkContext, saveExtraction } from "./pipeline.js";
import type { ExtractPromptVersion } from "./prompts.js";
import { loadCatalog } from "./resolve.js";

const log = createLogger("graph-batch");

/**
 * Graph extraction through the Batch API (Dec 8, 2026: Jihad's call, "go
 * ahead with Gemini... batch mode"). The same request as the synchronous job
 * (extractRequest: the same prompt version, model and settings), sent as a
 * file and answered later at half the price. Each answer goes through the
 * same saveExtraction (validation, rejections, the cache keyed by content
 * hash, model and prompt version) and the same graph write (extractChunk on
 * a cache hit: entity resolution, evidence, merges) as the synchronous path.
 *
 * Runs in the command's own process (npm run graph -- batch-*), not on the
 * model queue: a batch is one upload and one job for thousands of texts, and
 * the queue is shared with another session's worker, which must not take it.
 *
 * Resumable at every step, with the state in the database (kg_batch_jobs,
 * kg_batch_items, migration 010):
 *   building   the job's rows written, its file not yet uploaded
 *   uploaded   the file is on Google's side (file_name kept); next: create,
 *              after looking the display name up (creation isn't idempotent)
 *   submitted  the job runs (batch_name kept); polled until it ends
 *   succeeded  answers ready; downloaded (resumable) and ingested
 *   ingested   every answer applied; the graph write follows
 *   failed, cancelled, expired: closed; its texts can go in a new job
 * An answer is applied once: its item leaves 'pending' in the transaction
 * that stores its facts, so a crash mid-ingest and a second run never apply
 * it twice.
 */

export interface BatchText {
  contentHash: string;
  chunkId: string;
  estInputTokens: number;
}

export type ItemMode = "ingest" | "compare";

export interface JobRow {
  id: string;
  display_name: string;
  model: string;
  prompt_version: number;
  state: string;
  file_name: string | null;
  batch_name: string | null;
  responses_file: string | null;
  results_path: string | null;
  requests: number;
  est_input_tokens: string;
  projected_usd: string;
}

/** Splits texts into jobs of at most maxTokens estimated input tokens each, in order (pure). */
export function splitIntoJobs(texts: BatchText[], maxTokens: number): BatchText[][] {
  const jobs: BatchText[][] = [];
  let current: BatchText[] = [];
  let tokens = 0;
  for (const t of texts) {
    if (current.length > 0 && tokens + t.estInputTokens > maxTokens) {
      jobs.push(current);
      current = [];
      tokens = 0;
    }
    current.push(t);
    tokens += t.estInputTokens;
  }
  if (current.length > 0) jobs.push(current);
  return jobs;
}

/** Job states whose texts are spoken for (a new job must not send them again). */
const LIVE_STATES = ["building", "uploaded", "submitted", "succeeded"];

/** Content hashes already cached for this model and prompt, or waiting in a live job. */
export async function takenHashes(pool: Pool, model: string, promptVersion: number): Promise<Set<string>> {
  const { rows } = await pool.query<{ h: string }>(
    `SELECT content_hash AS h FROM kg_extractions WHERE model = $1 AND prompt_version = $2
     UNION SELECT i.content_hash FROM kg_batch_items i JOIN kg_batch_jobs j ON j.id = i.job_id
      WHERE j.model = $1 AND j.prompt_version = $2 AND i.mode = 'ingest' AND (j.state = ANY($3::text[]) OR i.state = 'ingested')`,
    [model, promptVersion, LIVE_STATES],
  );
  return new Set(rows.map((r) => r.h));
}

async function jobByName(pool: Pool, displayName: string): Promise<JobRow | null> {
  const { rows } = await pool.query<JobRow>("SELECT * FROM kg_batch_jobs WHERE display_name = $1", [displayName]);
  return rows[0] ?? null;
}

async function setJob(pool: Pool, id: string, fields: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(fields);
  await pool.query(`UPDATE kg_batch_jobs SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1`, [id, ...keys.map((k) => fields[k])]);
}

/** Every item's request, rebuilt from its chunk (the same request the synchronous job sends). */
async function requestsOf(pool: Pool, jobId: string, thinking: ExtractThinking, promptVersion: ExtractPromptVersion): Promise<Map<string, ChatRequest>> {
  const { rows } = await pool.query<{ key: string; chunk_id: string }>("SELECT key, chunk_id FROM kg_batch_items WHERE job_id = $1 ORDER BY key", [jobId]);
  const out = new Map<string, ChatRequest>();
  for (const r of rows) {
    const loaded = await loadChunkContext(pool, r.chunk_id);
    if (!loaded) throw new Error(`chunk ${r.chunk_id} of batch item ${r.key} is gone`);
    out.set(r.key, extractRequest(loaded.ctx, thinking, promptVersion));
  }
  return out;
}

export interface SubmitOptions {
  displayName: string;
  texts: (BatchText & { mode: ItemMode })[];
  promptVersion: ExtractPromptVersion;
  thinking: ExtractThinking;
  projectedUsd: number;
  /** Where the request file is kept (logs/batch). */
  dir: string;
}

/** Writes the job's rows (or finds them, on a second run), then takes it as far as 'submitted'. */
export async function submitJob(pool: Pool, batch: BatchChatModel, opts: SubmitOptions): Promise<JobRow> {
  let job = await jobByName(pool, opts.displayName);
  if (!job) {
    const est = opts.texts.reduce((n, t) => n + t.estInputTokens, 0);
    job = await inTransaction(pool, async (client) => {
      const { rows } = await client.query<JobRow>(
        `INSERT INTO kg_batch_jobs (display_name, model, prompt_version, state, requests, est_input_tokens, projected_usd)
         VALUES ($1, $2, $3, 'building', $4, $5, $6) RETURNING *`,
        [opts.displayName, batch.model, opts.promptVersion, opts.texts.length, est, opts.projectedUsd],
      );
      const j = rows[0]!;
      for (let i = 0; i < opts.texts.length; i += 500) {
        const part = opts.texts.slice(i, i + 500);
        await client.query(
          `INSERT INTO kg_batch_items (job_id, key, content_hash, chunk_id, mode, est_input_tokens)
           SELECT $1, h, h, c, m, t FROM unnest($2::text[], $3::bigint[], $4::text[], $5::int[]) AS u(h, c, m, t)`,
          [j.id, part.map((t) => t.contentHash), part.map((t) => t.chunkId), part.map((t) => t.mode), part.map((t) => t.estInputTokens)],
        );
      }
      return j;
    });
    log.info("batch job recorded", { displayName: opts.displayName, jobId: job.id, requests: opts.texts.length, estInputTokens: est, projectedUsd: opts.projectedUsd.toFixed(4), model: batch.model, promptVersion: opts.promptVersion });
  } else {
    log.info("batch job found: resuming", { displayName: opts.displayName, jobId: job.id, state: job.state });
  }
  return advanceJob(pool, batch, job, opts.thinking, opts.dir);
}

/** Takes a job from 'building' or 'uploaded' to 'submitted'; any other state is returned as is. */
export async function advanceJob(pool: Pool, batch: BatchChatModel, job: JobRow, thinking: ExtractThinking, dir: string): Promise<JobRow> {
  const startedAt = Date.now();
  if (job.state === "building") {
    const requests = await requestsOf(pool, job.id, thinking, job.prompt_version as ExtractPromptVersion);
    const content = batch.requestFile([...requests].map(([key, request]) => ({ key, request })));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${job.display_name}.requests.jsonl`);
    writeFileSync(path, content);
    log.info("batch request file written", { displayName: job.display_name, path, lines: requests.size, bytes: Buffer.byteLength(content) });
    const fileName = await batch.upload(content, job.display_name);
    await setJob(pool, job.id, { state: "uploaded", file_name: fileName });
    job = { ...job, state: "uploaded", file_name: fileName };
  }
  if (job.state === "uploaded") {
    // A crash between create and saving its name would leave a job we don't know: look first.
    const existing = await batch.findByDisplayName(job.display_name);
    const name = existing?.name ?? (await batch.create(job.file_name!, job.display_name));
    if (existing) log.info("batch job already existed under its display name: not created again", { displayName: job.display_name, name });
    await setJob(pool, job.id, { state: "submitted", batch_name: name, provider_state: existing?.rawState ?? null });
    job = { ...job, state: "submitted", batch_name: name };
    log.info("batch job submitted", { displayName: job.display_name, name, ms: Date.now() - startedAt });
  }
  return job;
}

export interface IngestSummary {
  results: number;
  ingested: number;
  compared: number;
  failed: number;
  skipped: number;
  unknownKeys: number;
  missing: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

interface ItemRow {
  key: string;
  content_hash: string;
  chunk_id: string;
  mode: ItemMode;
  state: string;
}

/**
 * Applies a finished job's answers. Each answer, in its own transaction: the
 * item is locked; if it already left 'pending' it is skipped (a second run);
 * an 'ingest' item goes through saveExtraction exactly like a synchronous
 * reply (purpose 'extract-batch'); a 'compare' item is validated the same way
 * but its facts stay in the item (purpose 'extract-batch-pilot'); an error
 * answer marks the item failed (its text can go in a later job).
 */
export async function ingestResults(pool: Pool, job: JobRow, results: BatchResult[]): Promise<IngestSummary> {
  const sum: IngestSummary = { results: results.length, ingested: 0, compared: 0, failed: 0, skipped: 0, unknownKeys: 0, missing: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 };
  const promptVersion = job.prompt_version as ExtractPromptVersion;
  for (const result of results) {
    const outcome = await inTransaction(pool, async (client) => {
      const { rows } = await client.query<ItemRow>("SELECT key, content_hash, chunk_id, mode, state FROM kg_batch_items WHERE job_id = $1 AND key = $2 FOR UPDATE", [job.id, result.key]);
      const item = rows[0];
      if (!item) return "unknown" as const;
      if (item.state !== "pending") return "skipped" as const;
      if (result.error || result.text === undefined || !result.usage) {
        await client.query("UPDATE kg_batch_items SET state = 'failed', error = $3, done_at = now() WHERE job_id = $1 AND key = $2", [job.id, item.key, result.error ?? "no answer"]);
        log.warn("batch answer failed", { job: job.display_name, key: item.key, chunkId: item.chunk_id, error: result.error });
        return "failed" as const;
      }
      const loaded = await loadChunkContext(pool, item.chunk_id);
      if (!loaded) {
        await client.query("UPDATE kg_batch_items SET state = 'failed', error = 'chunk gone', done_at = now() WHERE job_id = $1 AND key = $2", [job.id, item.key]);
        return "failed" as const;
      }
      const usage: ModelUsage = result.usage;
      if (item.mode === "compare") {
        await recordUsage(client, "extract-batch-pilot", usage);
        const { facts, rejected } = validateExtraction(result.text, loaded.ctx);
        await client.query(
          `UPDATE kg_batch_items SET state = 'compared', result = $3, rejected = $4, reasons = $5, json_failure = $6, input_tokens = $7, output_tokens = $8, cost_usd = $9, done_at = now()
            WHERE job_id = $1 AND key = $2`,
          [job.id, item.key, JSON.stringify(facts), rejected.length, JSON.stringify(rejected.map((r) => r.reason)), rejected.some((r) => r.reason.startsWith("the reply is not a JSON")), usage.inputTokens, usage.outputTokens, usage.costUsd],
        );
        log.info("batch answer compared", { job: job.display_name, chunkId: item.chunk_id, facts: facts.length, rejected: rejected.length, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costUsd: usage.costUsd.toFixed(6) });
      } else {
        const cached = await client.query("SELECT 1 FROM kg_extractions WHERE content_hash = $1 AND model = $2 AND prompt_version = $3", [item.content_hash, job.model, promptVersion]);
        if (cached.rowCount) {
          // Answered meanwhile by another path: the money is spent (recorded), the facts already stored.
          await recordUsage(client, "extract-batch", usage);
          log.warn("batch answer for a text already cached: cost recorded, facts not stored again", { job: job.display_name, key: item.key });
        } else {
          await saveExtraction(client, { ctx: loaded.ctx, contentHash: item.content_hash, model: job.model, promptVersion, text: result.text, usage, purpose: "extract-batch" });
        }
        const { rejected } = validateExtraction(result.text, loaded.ctx);
        await client.query(
          `UPDATE kg_batch_items SET state = 'ingested', rejected = $3, json_failure = $4, input_tokens = $5, output_tokens = $6, cost_usd = $7, done_at = now() WHERE job_id = $1 AND key = $2`,
          [job.id, item.key, rejected.length, rejected.some((r) => r.reason.startsWith("the reply is not a JSON")), usage.inputTokens, usage.outputTokens, usage.costUsd],
        );
      }
      return { usage, mode: item.mode };
    });
    if (outcome === "unknown") {
      sum.unknownKeys++;
      log.warn("batch answer with a key not in the job", { job: job.display_name, key: result.key });
    } else if (outcome === "skipped") sum.skipped++;
    else if (outcome === "failed") sum.failed++;
    else {
      if (outcome.mode === "compare") sum.compared++;
      else sum.ingested++;
      sum.costUsd += outcome.usage.costUsd;
      sum.inputTokens += outcome.usage.inputTokens;
      sum.outputTokens += outcome.usage.outputTokens;
    }
  }
  const { rows } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM kg_batch_items WHERE job_id = $1 AND state = 'pending'", [job.id]);
  sum.missing = Number(rows[0]!.n);
  log.info("batch answers applied", { job: job.display_name, ...sum, costUsd: sum.costUsd.toFixed(4) });
  return sum;
}

/** A chat model that must never be called: the graph write after a batch only reads the cache. */
export function cacheOnlyModel(model: string): ChatModel {
  return {
    provider: "cache-only",
    model,
    generate: () => Promise.reject(new Error(`graph write after a batch made a model call for ${model}: the text should have been cached`)),
  };
}

/**
 * Polls one job once and, when it has succeeded, downloads and applies its
 * answers. Returns the job's state after this round.
 */
export async function pollJob(pool: Pool, batch: BatchChatModel, job: JobRow, thinking: ExtractThinking, dir: string): Promise<{ state: string; summary?: IngestSummary }> {
  if (job.state === "building" || job.state === "uploaded") job = await advanceJob(pool, batch, job, thinking, dir);
  if (job.state === "submitted") {
    const status = await batch.status(job.batch_name!);
    log.info("batch job state", { job: job.display_name, name: job.batch_name, state: status.state, rawState: status.rawState, stats: status.stats ? JSON.stringify(status.stats) : undefined });
    if (["failed", "cancelled", "expired"].includes(status.state)) {
      await setJob(pool, job.id, { state: status.state, provider_state: status.rawState, stats: status.stats ? JSON.stringify(status.stats) : null, error: status.error ?? null });
      log.error("batch job ended without answers", { job: job.display_name, state: status.state, error: status.error });
      return { state: status.state };
    }
    if (status.state !== "succeeded") {
      await setJob(pool, job.id, { provider_state: status.rawState, stats: status.stats ? JSON.stringify(status.stats) : null });
      return { state: "submitted" };
    }
    if (!status.responsesFile) throw new Error(`batch ${job.batch_name} succeeded with no responses file`);
    await setJob(pool, job.id, { state: "succeeded", provider_state: status.rawState, responses_file: status.responsesFile, stats: status.stats ? JSON.stringify(status.stats) : null });
    job = { ...job, state: "succeeded", responses_file: status.responsesFile };
  }
  if (job.state !== "succeeded") return { state: job.state };
  mkdirSync(dir, { recursive: true });
  const path = job.results_path ?? join(dir, `${job.display_name}.results.jsonl`);
  if (!existsSync(path)) await batch.download(job.responses_file!, path);
  await setJob(pool, job.id, { results_path: path });
  const requests = await requestsOf(pool, job.id, thinking, job.prompt_version as ExtractPromptVersion);
  const results = batch.parseResults(readFileSync(path, "utf8"), requests);
  const summary = await ingestResults(pool, job, results);
  await setJob(pool, job.id, { state: "ingested" });
  return { state: "ingested", summary };
}

/**
 * The graph write after a batch: every current setting-1 chunk whose text is
 * cached for this model and prompt and that has no evidence yet goes through
 * extractChunk (selector facts + the cached LLM facts, entity resolution,
 * evidence, merges) with a model that refuses to be called. Safe to run
 * again: a written chunk has evidence and is skipped; writing one twice is
 * idempotent anyway (graph/store.ts deletes the chunk's own evidence first).
 */
export async function writeCachedChunks(pool: Pool, model: string, promptVersion: ExtractPromptVersion, concurrency = 4, limit?: number): Promise<{ chunks: number; written: number; failed: number; ms: number }> {
  const startedAt = Date.now();
  const { rows } = await pool.query<{ id: string }>(
    `SELECT c.id FROM chunks c JOIN versions v ON v.id = c.version_id
      WHERE c.setting = $1 AND ${CURRENT_VERSION_SQL}
        AND EXISTS (SELECT 1 FROM kg_extractions k WHERE k.content_hash = c.content_hash AND k.model = $2 AND k.prompt_version = $3)
        AND NOT EXISTS (SELECT 1 FROM kg_evidence e WHERE e.chunk_id = c.id)
      ORDER BY c.id ${limit ? `LIMIT ${Number(limit)}` : ""}`,
    [GRAPH_SETTING, model, promptVersion],
  );
  const catalog = await loadCatalog(pool);
  const chat = cacheOnlyModel(model);
  let next = 0;
  let written = 0;
  let failed = 0;
  log.info("graph write after batch: start", { chunks: rows.length, model, promptVersion, concurrency });
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= rows.length) return;
      try {
        const r = await extractChunk(pool, chat, rows[i]!.id, catalog, "default", promptVersion);
        if (r.outcome === "extracted") written++;
      } catch (error) {
        failed++;
        log.error("graph write failed for a chunk", { chunkId: rows[i]!.id, error, stack: error instanceof Error ? error.stack : undefined });
      }
      if ((i + 1) % 250 === 0) log.info("graph write progress", { done: i + 1, of: rows.length, written, failed, s: Math.round((Date.now() - startedAt) / 1000) });
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  const out = { chunks: rows.length, written, failed, ms: Date.now() - startedAt };
  log.info("graph write after batch: done", out);
  return out;
}
