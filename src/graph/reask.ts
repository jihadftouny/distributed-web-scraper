import type { ChatModel } from "../models/types.js";
import { CURRENT_VERSION_SQL } from "../rag/current.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { cacheOnlyModel } from "./batch.js";
import { validateExtraction } from "./extract.js";
import { extractChunk, extractRequest, GRAPH_SETTING, inTransaction, loadChunkContext, saveExtraction } from "./pipeline.js";
import type { ExtractPromptVersion } from "./prompts.js";
import { loadCatalog } from "./resolve.js";

const log = createLogger("graph-reask");

/**
 * Asking a JSON failure again (ADR-027; Jihad, Dec 8, 2026: "re-ask the 65
 * texts whose batch replies were invalid JSON"). The one exception to "a
 * stored text is never asked again", and a narrow one:
 *
 *   - only a text whose stored extraction (kg_extractions) for this model and
 *     prompt holds no facts AND whose rejection for that model says the reply
 *     was not JSON; any other text is refused before a call is made;
 *   - at most once with the response schema (ADR-028; every request carries it
 *     since Dec 8, 2026): kg_reasks has one row per text, model, prompt and
 *     schema, so the 14 texts asked once before the schema existed could be
 *     asked once more with it (a text with the schema
 *     that fails again stays a failure and is never asked again);
 *   - the same request as every other path (extractRequest), the same
 *     saveExtraction (validation, rejections, the cache) in one transaction
 *     with the old cache row's removal and the kg_reasks record, then the
 *     same graph write (extractChunk reading the cache) for every current
 *     chunk with this text.
 *
 * The old failure's rejection row stays in kg_rejections: it is history.
 */

const NOT_JSON = "the reply is not a JSON object with nodes and edges";

/** Where a reply stops being JSON: the parser's message and the text around that spot (pure; for the log). */
export function jsonErrorAt(text: string): { error: string; around: string } | null {
  try {
    JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
    return null;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const at = Number(/position (\d+)/.exec(error)?.[1] ?? -1);
    return { error, around: at >= 0 ? text.slice(Math.max(0, at - 50), at + 30) : "" };
  }
}

export interface JsonFailure {
  contentHash: string;
  chunkId: string;
  oldReason: string;
  oldReply: string | null;
}

/**
 * Texts whose stored extraction is a JSON failure and that were never re-asked.
 * from "batch": only those whose failed reply came from a Batch API job (the 65 of
 * Dec 8); "all": the synchronous path's failures too.
 */
export async function jsonFailures(pool: Pool, model: string, promptVersion: number, from: "batch" | "all" = "all"): Promise<JsonFailure[]> {
  const { rows } = await pool.query<{ content_hash: string; chunk_id: string; reason: string; item: unknown }>(
    `SELECT DISTINCT ON (k.content_hash) k.content_hash, c.id AS chunk_id, r.reason, r.item
       FROM kg_extractions k
       JOIN kg_rejections r ON r.content_hash = k.content_hash AND r.model = k.model AND r.reason = $3
       JOIN chunks c ON c.content_hash = k.content_hash AND c.setting = $4
       JOIN versions v ON v.id = c.version_id
      WHERE k.model = $1 AND k.prompt_version = $2 AND jsonb_array_length(k.result) = 0 AND ${CURRENT_VERSION_SQL}
        AND ($5 = 'all' OR EXISTS (SELECT 1 FROM kg_batch_items i JOIN kg_batch_jobs j ON j.id = i.job_id WHERE i.content_hash = k.content_hash AND j.model = k.model AND j.prompt_version = k.prompt_version AND i.json_failure))
        AND NOT EXISTS (SELECT 1 FROM kg_reasks q WHERE q.content_hash = k.content_hash AND q.model = k.model AND q.prompt_version = k.prompt_version AND q.response_schema)
      ORDER BY k.content_hash, r.id, c.id`,
    [model, promptVersion, NOT_JSON, GRAPH_SETTING, from],
  );
  return rows.map((r) => ({ contentHash: r.content_hash, chunkId: r.chunk_id, oldReason: r.reason, oldReply: typeof r.item === "string" ? r.item : r.item == null ? null : JSON.stringify(r.item) }));
}

export interface ReaskResult {
  contentHash: string;
  chunkId: string;
  outcome: "reasked" | "refused";
  reason?: string;
  jsonOk?: boolean;
  facts?: number;
  rejected?: number;
  costUsd: number;
  chunksWritten?: number;
}

/** Asks one JSON failure again and applies the answer like any other (see the module comment). */
export async function reaskJsonFailure(pool: Pool, chat: ChatModel, failure: JsonFailure, promptVersion: ExtractPromptVersion): Promise<ReaskResult> {
  const { contentHash, chunkId } = failure;
  // The guard, read again here (not trusted from the list): still a stored JSON failure, never re-asked.
  const still = (await jsonFailures(pool, chat.model, promptVersion)).some((f) => f.contentHash === contentHash);
  if (!still) {
    log.warn("re-ask refused: the stored extraction is not a JSON failure, or it was re-asked before", { chunkId, contentHash, model: chat.model, promptVersion });
    return { contentHash, chunkId, outcome: "refused", reason: "not a stored JSON failure, or re-asked before", costUsd: 0 };
  }
  const loaded = await loadChunkContext(pool, chunkId);
  if (!loaded) return { contentHash, chunkId, outcome: "refused", reason: "chunk gone", costUsd: 0 };
  const startedAt = Date.now();
  const { text, usage } = await chat.generate(extractRequest(loaded.ctx, "default", promptVersion));
  const check = validateExtraction(text, loaded.ctx);
  const jsonOk = !check.rejected.some((r) => r.reason === NOT_JSON);
  const saved = await inTransaction(pool, async (client) => {
    await client.query("DELETE FROM kg_extractions WHERE content_hash = $1 AND model = $2 AND prompt_version = $3", [contentHash, chat.model, promptVersion]);
    const out = await saveExtraction(client, { ctx: loaded.ctx, contentHash, model: chat.model, promptVersion, text, usage, purpose: "extract-reask" });
    await client.query(
      `INSERT INTO kg_reasks (content_hash, model, prompt_version, chunk_id, old_reason, old_reply, new_json_ok, new_facts, new_rejected, new_reasons, input_tokens, output_tokens, cost_usd, response_schema)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, true)`,
      [contentHash, chat.model, promptVersion, chunkId, failure.oldReason, failure.oldReply, jsonOk, out.facts.length, out.rejected, JSON.stringify(check.rejected.map((r) => r.reason)), usage.inputTokens, usage.outputTokens, usage.costUsd],
    );
    return out;
  });
  // The graph write for every current chunk with this text, from the cache (no second call).
  const { rows } = await pool.query<{ id: string }>(`SELECT c.id FROM chunks c JOIN versions v ON v.id = c.version_id WHERE c.content_hash = $1 AND c.setting = $2 AND ${CURRENT_VERSION_SQL} ORDER BY c.id`, [contentHash, GRAPH_SETTING]);
  const catalog = await loadCatalog(pool);
  const cacheOnly = cacheOnlyModel(chat.model);
  let written = 0;
  for (const r of rows) {
    const w = await extractChunk(pool, cacheOnly, r.id, catalog, "default", promptVersion);
    if (w.outcome === "extracted") written++;
  }
  log.info("re-asked a JSON failure", {
    chunkId,
    contentHash,
    model: chat.model,
    promptVersion,
    oldReason: failure.oldReason,
    oldReply: failure.oldReply?.slice(0, 120),
    jsonOk,
    facts: saved.facts.length,
    rejected: saved.rejected,
    reasons: check.rejected.map((r) => r.reason).join(" | ").slice(0, 300),
    ...(jsonOk ? {} : { parseError: jsonErrorAt(text)?.error, parseErrorAt: jsonErrorAt(text)?.around }),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    costUsd: usage.costUsd.toFixed(6),
    chunksWritten: written,
    ms: Date.now() - startedAt,
  });
  return { contentHash, chunkId, outcome: "reasked", jsonOk, facts: saved.facts.length, rejected: saved.rejected, costUsd: usage.costUsd, chunksWritten: written };
}
