import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { cacheOnlyModel } from "./batch.js";
import { checkSpan } from "./closeMatch.js";
import { validateExtraction } from "./extract.js";
import type { Fact } from "./facts.js";
import { extractChunk, GRAPH_SETTING, loadChunkContext } from "./pipeline.js";
import type { ExtractPromptVersion } from "./prompts.js";
import { loadCatalog } from "./resolve.js";
import { CURRENT_VERSION_SQL } from "../rag/current.js";

const log = createLogger("close-recheck");

/**
 * Decision C6 applied to what is already stored: the items the exact span
 * rule refused ("span is not in the chunk", kg_rejections) are checked again
 * by the close rule (graph/closeMatch.ts), with no model call. Each one that
 * passes, and passes every other check of the validator, is admitted:
 *
 *   1. its fact is recorded in kg_close_admitted (migration 014) with the
 *      rejection it came from, the model's span and the chunk's sentence;
 *   2. every current chunk with that text is written again through the
 *      normal path (extractChunk on a cache hit: selector facts + cached LLM
 *      facts + the admitted ones, entity resolution, evidence, merges), so
 *      provenance and resolution are exactly those of any other fact.
 *
 * Reversible: removeAdmitted() deletes the rows and writes the same chunks
 * again, which leaves them as they were. Both need GRAPH_SPAN_MATCH set
 * accordingly (close to admit; either to remove).
 *
 * A rejected item is checked inside its own reply's context: an edge from a
 * program needs that program declared among the reply's nodes, so the
 * program and department nodes of the text's cached facts are put back in
 * front of it.
 */

interface RejectionRow {
  id: string;
  chunk_id: string;
  content_hash: string;
  item: Record<string, unknown> | null;
}

/** The program and department nodes of a cached extraction, as reply items again (so an edge can name them). */
export function declaredNodes(cached: Fact[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const f of cached) {
    if (f.kind !== "node") continue;
    if (f.node.type === "Program") out.push({ type: "Program", name: f.node.name, kind: f.node.props?.kind ?? "other", span: f.span });
    if (f.node.type === "Department") out.push({ type: "Department", ...(f.node.props?.code ? { code: f.node.props.code } : {}), name: f.node.name, span: f.span });
  }
  return out;
}

/** One rejected item re-checked by the close rule (pure): the fact it now gives, or null. */
export function recheckItem(item: Record<string, unknown>, cached: Fact[], ctx: { site: string; text: string }): { fact: Fact; sentence: string; share: number } | null {
  if (typeof item.span !== "string") return null;
  const check = checkSpan(item.span, ctx.text, "close");
  if (!check.ok || check.how !== "close") return null;
  const nodes = declaredNodes(cached);
  const isEdge = typeof item.from === "string" && typeof item.to === "string";
  const base = validateExtraction(JSON.stringify({ nodes, edges: [] }), ctx, "exact").facts.length;
  const result = validateExtraction(JSON.stringify({ nodes: isEdge ? nodes : [...nodes, item], edges: isEdge ? [item] : [] }), ctx, "close");
  const fact = result.facts[base];
  if (!fact || result.facts.length !== base + 1) return null;
  return { fact, sentence: check.sentence!, share: check.share! };
}

export interface RecheckSummary {
  rejections: number;
  passSpan: number;
  admitted: number;
  admittedNodes: number;
  admittedEdges: number;
  alreadyAdmitted: number;
  texts: number;
  chunksWritten: number;
  ms: number;
}

/** The current setting-1 chunks with these texts. */
async function chunksWithTexts(pool: Pool, hashes: string[]): Promise<string[]> {
  if (hashes.length === 0) return [];
  const { rows } = await pool.query<{ id: string }>(
    `SELECT c.id FROM chunks c JOIN versions v ON v.id = c.version_id WHERE c.setting = $1 AND c.content_hash = ANY($2::text[]) AND ${CURRENT_VERSION_SQL} ORDER BY c.id`,
    [GRAPH_SETTING, hashes],
  );
  return rows.map((r) => r.id);
}

/** Writes these chunks again from the cache (no model call), 4 at a time. */
async function rewrite(pool: Pool, chunkIds: string[], model: string, promptVersion: ExtractPromptVersion): Promise<number> {
  const catalog = await loadCatalog(pool);
  const chat = cacheOnlyModel(model);
  let next = 0;
  let written = 0;
  const startedAt = Date.now();
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= chunkIds.length) return;
      const r = await extractChunk(pool, chat, chunkIds[i]!, catalog, "default", promptVersion);
      if (r.outcome === "extracted") written++;
      if ((i + 1) % 250 === 0) log.info("rewrite progress", { done: i + 1, of: chunkIds.length, s: Math.round((Date.now() - startedAt) / 1000) });
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return written;
}

/** Re-checks every stored span rejection; with apply, admits the passes and writes their chunks again. */
export async function recheckRejections(pool: Pool, o: { model: string; promptVersion: ExtractPromptVersion; apply: boolean }): Promise<RecheckSummary> {
  const startedAt = Date.now();
  const { rows } = await pool.query<RejectionRow>(
    `SELECT r.id, r.chunk_id, r.content_hash, r.item FROM kg_rejections r
      WHERE r.reason = 'span is not in the chunk' AND r.model = $1
        AND EXISTS (SELECT 1 FROM kg_extractions k WHERE k.content_hash = r.content_hash AND k.model = $1 AND k.prompt_version = $2)
      ORDER BY r.id`,
    [o.model, o.promptVersion],
  );
  const done = new Set((await pool.query<{ rejection_id: string }>("SELECT rejection_id FROM kg_close_admitted")).rows.map((r) => r.rejection_id));
  const cache = new Map<string, Fact[]>();
  const sum: RecheckSummary = { rejections: rows.length, passSpan: 0, admitted: 0, admittedNodes: 0, admittedEdges: 0, alreadyAdmitted: 0, texts: 0, chunksWritten: 0, ms: 0 };
  const hashes = new Set<string>();
  const seenFacts = new Set<string>();
  for (const r of rows) {
    if (!r.item || typeof r.item !== "object") continue;
    const loaded = await loadChunkContext(pool, r.chunk_id);
    if (!loaded) continue;
    if (typeof r.item.span === "string" && checkSpan(r.item.span, loaded.ctx.text, "close").ok) sum.passSpan++;
    if (done.has(r.id)) {
      sum.alreadyAdmitted++;
      continue;
    }
    if (!cache.has(r.content_hash)) {
      const k = await pool.query<{ result: Fact[] }>("SELECT result FROM kg_extractions WHERE content_hash = $1 AND model = $2 AND prompt_version = $3", [r.content_hash, o.model, o.promptVersion]);
      cache.set(r.content_hash, k.rows[0]?.result ?? []);
    }
    const out = recheckItem(r.item, cache.get(r.content_hash)!, loaded.ctx);
    if (!out) continue;
    const key = `${r.content_hash} ${JSON.stringify(out.fact)}`;
    if (seenFacts.has(key)) continue; // the same item rejected twice for one text
    seenFacts.add(key);
    sum.admitted++;
    if (out.fact.kind === "node") sum.admittedNodes++;
    else sum.admittedEdges++;
    hashes.add(r.content_hash);
    if (o.apply) {
      await pool.query(
        "INSERT INTO kg_close_admitted (rejection_id, content_hash, model, prompt_version, fact, model_span, share) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (rejection_id) DO NOTHING",
        [r.id, r.content_hash, o.model, o.promptVersion, JSON.stringify(out.fact), String(r.item.span), out.share],
      );
    }
  }
  sum.texts = hashes.size;
  log.info("rejections re-checked by the close rule", { rejections: sum.rejections, passSpan: sum.passSpan, admitted: sum.admitted, admittedNodes: sum.admittedNodes, admittedEdges: sum.admittedEdges, alreadyAdmitted: sum.alreadyAdmitted, texts: sum.texts, apply: o.apply });
  if (o.apply && hashes.size > 0) {
    const chunks = await chunksWithTexts(pool, [...hashes]);
    sum.chunksWritten = await rewrite(pool, chunks, o.model, o.promptVersion);
    log.info("chunks written again with the admitted facts", { chunks: chunks.length, written: sum.chunksWritten });
  }
  sum.ms = Date.now() - startedAt;
  return sum;
}

/** Takes every admitted fact out: the rows deleted, their chunks written again from the cache alone. */
export async function removeAdmitted(pool: Pool, o: { model: string; promptVersion: ExtractPromptVersion }): Promise<{ removed: number; chunksWritten: number; ms: number }> {
  const startedAt = Date.now();
  const { rows } = await pool.query<{ content_hash: string }>("DELETE FROM kg_close_admitted WHERE model = $1 AND prompt_version = $2 RETURNING content_hash", [o.model, o.promptVersion]);
  const chunks = await chunksWithTexts(pool, [...new Set(rows.map((r) => r.content_hash))]);
  const chunksWritten = await rewrite(pool, chunks, o.model, o.promptVersion);
  const out = { removed: rows.length, chunksWritten, ms: Date.now() - startedAt };
  log.info("close-match admissions removed, chunks written again from the cache", out);
  return out;
}
