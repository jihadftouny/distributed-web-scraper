import type pg from "pg";

import type { ChatModel, ChatRequest, ModelUsage } from "../models/types.js";
import { CURRENT_VERSION_SQL } from "../rag/current.js";
import { recordUsage } from "../rag/indexer.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { spanMatchMode } from "./closeMatch.js";
import { EXTRACT_SCHEMA, validateExtraction } from "./extract.js";
import { type ChunkContext, type Fact, selectorFacts } from "./facts.js";
import { EXTRACT_PROMPT_VERSION, type ExtractPromptVersion, extractPrompt, extractSystem } from "./prompts.js";
import { type CourseCatalog, loadCatalog } from "./resolve.js";
import { writeChunkFacts, type WriteResult } from "./store.js";

const log = createLogger("extract");

/**
 * Extraction of one chunk (the brief, Part C.2), run as a queued job
 * (worker/modelJobs.ts, kind "extract"):
 *
 *   1. read the chunk and its version's stored fields; skip it unless it is
 *      setting 1 (ADR-022's default, the graph's source) and current;
 *   2. the selector facts: Phase 1's fields, no model call (graph/facts.ts);
 *   3. the LLM facts: from the cache when this text was extracted before by
 *      the same model and prompt; otherwise one call, validated item by item
 *      (graph/extract.ts), every refusal logged and saved (kg_rejections);
 *   4. write both into the graph (graph/store.ts): entity resolution,
 *      evidence, and the old version's evidence removed.
 */

export const GRAPH_SETTING = 1;

/** default: the model's own thinking (nothing sent); lowest: the lowest level it allows (GEMINI_EXTRACT_THINKING). */
export type ExtractThinking = "default" | "lowest";

/**
 * The extraction request for a chunk, with the prompt version's system text
 * and the reply's schema (ADR-028: Google then constrains the reply to valid
 * JSON; since Dec 8, 2026, on every path: the queued job, the Batch API and
 * the re-ask). The thinking setting is carried only when it is "lowest".
 */
export function extractRequest(ctx: ChunkContext, thinking: ExtractThinking = "default", promptVersion: ExtractPromptVersion = EXTRACT_PROMPT_VERSION): ChatRequest {
  return { system: extractSystem(promptVersion), prompt: extractPrompt(ctx), json: true, schema: EXTRACT_SCHEMA, ...(thinking === "lowest" ? { lowestThinking: true } : {}) };
}

export interface ExtractResult {
  chunkId: string;
  outcome: "extracted" | "not-current";
  selectorFacts: number;
  llmFacts: number;
  rejected: number;
  cached: boolean;
  costUsd: number;
  write?: WriteResult;
  durationMs: number;
}

interface Row {
  chunk_id: string;
  setting: number;
  text: string;
  content_hash: string;
  site: string;
  document_key: string;
  version: number;
  version_id: string;
  url: string;
  title: string;
  course_code: string | null;
  title_line: string | null;
  subject_title: string | null;
  current: boolean;
}

/** The chunk with its version's fields, and whether that version is current. */
export async function loadChunkContext(pool: Pool, chunkId: string): Promise<{ ctx: ChunkContext; contentHash: string; current: boolean; setting: number } | null> {
  const { rows } = await pool.query<Row>(
    `SELECT c.id AS chunk_id, c.setting, c.text, c.content_hash, v.site, v.document_key, v.version, v.id AS version_id, v.url, v.title, v.course_code,
            (SELECT b.text FROM blocks b WHERE b.version_id = v.id AND b.position = 0 AND v.course_code IS NOT NULL AND v.site = 'yale') AS title_line,
            (SELECT p.title FROM versions p WHERE p.site = v.site AND p.url = v.url AND p.course_code IS NULL ORDER BY p.version DESC LIMIT 1) AS subject_title,
            (${CURRENT_VERSION_SQL}) AS current
       FROM chunks c JOIN versions v ON v.id = c.version_id WHERE c.id = $1`,
    [chunkId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    ctx: {
      chunkId: r.chunk_id,
      site: r.site,
      documentKey: r.document_key,
      version: r.version,
      versionId: r.version_id,
      url: r.url,
      title: r.title,
      courseCode: r.course_code,
      titleLine: r.title_line,
      subjectTitle: r.subject_title,
      text: r.text,
    },
    contentHash: r.content_hash,
    current: r.current,
    setting: r.setting,
  };
}

/** A database handle: the pool, or one client inside a transaction. */
export type Db = Pick<Pool, "query">;

/**
 * Stores one extraction reply for a text: the call's cost (model_calls), the
 * validated facts (the cache, kg_extractions), every refused item
 * (kg_rejections, also logged). The ONE place a reply becomes stored facts:
 * the synchronous job and the Batch API's results both come through here
 * (graph/batch.ts), so a text is stored the same way whichever path answered.
 * The caller runs it inside a transaction, so a crash leaves all or nothing.
 * Every reply stored from Dec 8, 2026 on was asked with the response schema
 * (extractRequest, ADR-028), so its cache row says so; a reply that was JSON
 * only after the bare-key repair is kept, counted (repaired_keys) and logged.
 */
export async function saveExtraction(
  db: Db,
  input: { ctx: ChunkContext; contentHash: string; model: string; promptVersion: ExtractPromptVersion; text: string; usage: ModelUsage; purpose: string; thinking?: ExtractThinking },
): Promise<{ facts: Fact[]; rejected: number; repairedKeys: number }> {
  const { ctx, contentHash, model, promptVersion, text, usage } = input;
  await recordUsage(db, input.purpose, usage);
  const { facts, rejected, repairedKeys = 0, closeMatched = 0 } = validateExtraction(text, ctx);
  if (closeMatched > 0) log.info("extraction items kept by the close match (GRAPH_SPAN_MATCH=close)", { chunkId: ctx.chunkId, closeMatched });
  if (repairedKeys > 0) log.warn("extraction reply repaired: known keys had lost their quotes", { chunkId: ctx.chunkId, model, repairedKeys, facts: facts.length });
  for (const r of rejected) {
    log.warn("extraction item rejected", { chunkId: ctx.chunkId, reason: r.reason, item: JSON.stringify(r.item).slice(0, 300) });
    await db.query("INSERT INTO kg_rejections (chunk_id, content_hash, model, item, reason) VALUES ($1, $2, $3, $4, $5)", [ctx.chunkId, contentHash, model, JSON.stringify(r.item ?? null), r.reason]);
  }
  await db.query(
    `INSERT INTO kg_extractions (content_hash, model, prompt_version, result, rejected, response_schema, repaired_keys) VALUES ($1, $2, $3, $4, $5, true, $6)
     ON CONFLICT (content_hash, model, prompt_version) DO NOTHING`,
    [contentHash, model, promptVersion, JSON.stringify(facts), rejected.length, repairedKeys],
  );
  log.info("extraction call", { chunkId: ctx.chunkId, model, promptVersion, purpose: input.purpose, thinking: input.thinking ?? "default", schema: true, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, thoughtTokens: usage.thoughtTokens, facts: facts.length, rejected: rejected.length, repairedKeys, costUsd: usage.costUsd.toFixed(6), ms: usage.durationMs });
  return { facts, rejected: rejected.length, repairedKeys };
}

/** Runs fn inside one transaction on its own client. */
export async function inTransaction<T>(pool: Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Decision C6: the facts the close rule admitted for this text after the fact
 * (graph/closeRecheck.ts), added only while GRAPH_SPAN_MATCH=close. Under
 * exact (the default) they stay out of the graph.
 */
async function closeAdmitted(pool: Pool, contentHash: string, model: string, promptVersion: ExtractPromptVersion): Promise<Fact[]> {
  if (spanMatchMode(process.env.GRAPH_SPAN_MATCH) !== "close") return [];
  const { rows } = await pool.query<{ fact: Fact }>("SELECT fact FROM kg_close_admitted WHERE content_hash = $1 AND model = $2 AND prompt_version = $3 ORDER BY id", [contentHash, model, promptVersion]);
  return rows.map((r) => r.fact);
}

/** The LLM's facts for this text: cached, or one validated call. */
async function llmFacts(pool: Pool, chat: ChatModel, ctx: ChunkContext, contentHash: string, thinking: ExtractThinking, promptVersion: ExtractPromptVersion): Promise<{ facts: Fact[]; rejected: number; cached: boolean; costUsd: number }> {
  const hit = await pool.query<{ result: Fact[]; rejected: number }>("SELECT result, rejected FROM kg_extractions WHERE content_hash = $1 AND model = $2 AND prompt_version = $3", [
    contentHash,
    chat.model,
    promptVersion,
  ]);
  if (hit.rows[0]) {
    const admitted = await closeAdmitted(pool, contentHash, chat.model, promptVersion);
    log.debug("extraction cache hit", { chunkId: ctx.chunkId, facts: hit.rows[0].result.length, closeAdmitted: admitted.length });
    return { facts: [...hit.rows[0].result, ...admitted], rejected: 0, cached: true, costUsd: 0 };
  }
  const { text, usage } = await chat.generate(extractRequest(ctx, thinking, promptVersion));
  const saved = await inTransaction(pool, (client) => saveExtraction(client, { ctx, contentHash, model: chat.model, promptVersion, text, usage, purpose: "extract", thinking }));
  return { ...saved, cached: false, costUsd: usage.costUsd };
}

export async function extractChunk(pool: Pool, chat: ChatModel, chunkId: string, catalog?: CourseCatalog, thinking: ExtractThinking = "default", promptVersion: ExtractPromptVersion = EXTRACT_PROMPT_VERSION): Promise<ExtractResult> {
  const startedAt = Date.now();
  const loaded = await loadChunkContext(pool, chunkId);
  if (!loaded || !loaded.current || loaded.setting !== GRAPH_SETTING) {
    log.info("chunk skipped", { chunkId, reason: !loaded ? "no such chunk" : !loaded.current ? "not the current version" : `setting ${loaded.setting}` });
    return { chunkId, outcome: "not-current", selectorFacts: 0, llmFacts: 0, rejected: 0, cached: false, costUsd: 0, durationMs: Date.now() - startedAt };
  }
  const { ctx, contentHash } = loaded;
  const fromSelectors = selectorFacts(ctx);
  const fromModel = await llmFacts(pool, chat, ctx, contentHash, thinking, promptVersion);
  const write = await writeChunkFacts(pool, ctx, [...fromSelectors, ...fromModel.facts], catalog ?? (await loadCatalog(pool)));
  const result: ExtractResult = {
    chunkId,
    outcome: "extracted",
    selectorFacts: fromSelectors.length,
    llmFacts: fromModel.facts.length,
    rejected: fromModel.rejected,
    cached: fromModel.cached,
    costUsd: fromModel.costUsd,
    write,
    durationMs: Date.now() - startedAt,
  };
  log.info("chunk extracted", { chunkId, site: ctx.site, version: ctx.version, selectorFacts: result.selectorFacts, llmFacts: result.llmFacts, rejected: result.rejected, cached: result.cached, ...write, costUsd: result.costUsd.toFixed(6), ms: result.durationMs });
  return result;
}

/** The setting-1 chunks of a version: what a new version re-extracts (the brief's updates). */
export async function chunksOfVersion(pool: Pool, versionId: string): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM chunks WHERE version_id = $1 AND setting = $2 ORDER BY position", [versionId, GRAPH_SETTING]);
  return rows.map((r) => r.id);
}
