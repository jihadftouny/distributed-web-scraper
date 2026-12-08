import type pg from "pg";

import { SEARCH_CONFIG } from "../crawler/documentStore.js";
import type { EmbeddingModel } from "../models/types.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import type { ChunkSetting } from "./chunk.js";
import { CURRENT_VERSION_SQL } from "./current.js";
import { recordUsage, toVectorLiteral } from "./indexer.js";
import { phraseTerms } from "./scope.js";

const log = createLogger("retrieve");

/**
 * Hybrid retrieval (the brief, Part A.4; ADR-023): two rankings of the same
 * chunks, merged.
 *
 * - Vector search: the question's embedding against every current chunk's,
 *   closest first (cosine distance, pgvector's <=>).
 * - Keyword search: Phase 1's (ADR-012), the same English word rules and
 *   ts_rank, run over chunks instead of whole documents. Words are joined by
 *   OR: a question's words rarely all appear in one chunk, and the ranking
 *   puts the chunks holding more of them first.
 * - Reciprocal rank fusion: each chunk scores 1/(60 + rank) in each list it
 *   appears in, summed. Ranks, not raw scores, because a distance and a
 *   keyword rank aren't on the same scale; 60 is the usual constant (Cormack
 *   et al., 2009).
 *
 * Both lists take the same filters inside the query: the site (optional),
 * the chunking setting, and current versions only (rag/current.ts), so an
 * old version's chunks are never returned.
 */

export const RRF_K = 60;
/** How many each list contributes before fusion. */
export const CANDIDATES = 40;

export interface RetrievedChunk {
  chunkId: string;
  site: string;
  documentKey: string;
  version: number;
  url: string;
  title: string;
  headingPath: string[];
  text: string;
  contentHash: string;
  /** 1-based; null when the chunk wasn't in that list. */
  vectorRank: number | null;
  keywordRank: number | null;
  score: number;
}

export interface RetrieveParams {
  question: string;
  site?: string;
  setting: ChunkSetting;
  k: number;
}

interface Row {
  chunk_id: string;
  site: string;
  document_key: string;
  version: number;
  url: string;
  title: string;
  heading_path: string[];
  text: string;
  content_hash: string;
}

/** The question's words as an OR query for to_tsquery: "prerequisites CPSC 2010?" → "prerequisites | CPSC | 2010". */
export function orQuery(question: string): string {
  const words = question.match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words)].join(" | ");
}

/** Fuses ranked lists of ids (pure): the sum of 1/(k + rank) over the lists an id appears in, best first. */
export function reciprocalRankFusion(lists: string[][], k = RRF_K): { id: string; score: number; ranks: (number | null)[] }[] {
  const scores = new Map<string, { score: number; ranks: (number | null)[] }>();
  lists.forEach((list, which) => {
    list.forEach((id, index) => {
      const entry = scores.get(id) ?? { score: 0, ranks: lists.map(() => null) };
      entry.score += 1 / (k + index + 1);
      entry.ranks[which] = index + 1;
      scores.set(id, entry);
    });
  });
  return [...scores].map(([id, e]) => ({ id, ...e })).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

const SELECT = `SELECT c.id AS chunk_id, v.site, v.document_key, v.version, v.url, v.title, c.heading_path, c.text, c.content_hash
    FROM chunks c JOIN versions v ON v.id = c.version_id`;
const FILTERS = `c.setting = $2 AND ($3::text IS NULL OR v.site = $3) AND ${CURRENT_VERSION_SQL}`;

async function vectorList(client: pg.PoolClient, model: string, vector: number[], site: string | null, setting: ChunkSetting): Promise<Row[]> {
  // The HNSW index (migration 007) returns its nearest first and the filters
  // run after it; iterative scans let it keep looking until enough rows pass.
  await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
  const { rows } = await client.query<Row>(
    `${SELECT} JOIN embeddings e ON e.model = $4 AND e.content_hash = c.content_hash
      WHERE ${FILTERS}
      ORDER BY e.embedding <=> $1::vector
      LIMIT ${CANDIDATES}`,
    [toVectorLiteral(vector), setting, site, model],
  );
  return rows;
}

async function keywordList(client: pg.PoolClient, question: string, site: string | null, setting: ChunkSetting): Promise<Row[]> {
  const query = orQuery(question);
  if (query === "") return [];
  // ADR-026.3: the question's multi-word terms (rag/scope.ts) as phrases.
  // Chunks holding a phrase rank first, the best phrase match first; the
  // rest follow by the OR query, as before. No term: the OR order alone.
  const phrases = phraseTerms(question);
  const { rows } = await client.query<Row>(
    `${SELECT}, to_tsquery($4::regconfig, $1) AS q,
            (SELECT string_agg('(' || pq::text || ')', ' | ')::tsquery AS ph
               FROM unnest($5::text[]) AS p, phraseto_tsquery($4::regconfig, p) AS pq
              WHERE pq::text <> '') AS phrases
      WHERE c.search_vector @@ q AND ${FILTERS}
      ORDER BY (phrases.ph IS NOT NULL AND c.search_vector @@ phrases.ph) DESC,
               CASE WHEN phrases.ph IS NULL THEN 0 ELSE ts_rank(c.search_vector, phrases.ph) END DESC,
               ts_rank(c.search_vector, q) DESC, c.id
      LIMIT ${CANDIDATES}`,
    [query, setting, site, SEARCH_CONFIG, phrases],
  );
  if (phrases.length > 0) log.debug("keyword search with phrases", { phrases: phrases.join(" ; "), hits: rows.length });
  return rows;
}

/**
 * Keeps the first chunk of each text (pure). A cross-listed Yale course sits
 * on each of its subject pages, so the same text can come back two or three
 * times and fill the context with copies; the best-ranked copy stays.
 */
export function dropSameText<T extends { contentHash: string }>(chunks: T[]): T[] {
  const seen = new Set<string>();
  return chunks.filter((c) => (seen.has(c.contentHash) ? false : (seen.add(c.contentHash), true)));
}

/** The question's embedding (one model call, logged and billed as "query"). */
export async function embedQuestion(pool: Pool, embedder: EmbeddingModel, question: string): Promise<number[]> {
  const { vectors, usage } = await embedder.embed([question], "query");
  await recordUsage(pool, "query", usage);
  return vectors[0]!;
}

/** The fused top k, with each chunk's place in both lists. Logs both lists' sizes and the time each step took. */
export async function hybridSearch(pool: Pool, embedder: EmbeddingModel, params: RetrieveParams): Promise<RetrievedChunk[]> {
  const startedAt = Date.now();
  const vector = await embedQuestion(pool, embedder, params.question);
  return searchWithVector(pool, embedder.model, vector, params, Date.now() - startedAt);
}

/** Hybrid search with the question's embedding already made (so one question can search several sites for one model call). */
export async function searchWithVector(pool: Pool, model: string, questionVector: number[], params: RetrieveParams, embedMs = 0): Promise<RetrievedChunk[]> {
  const embeddedAt = Date.now();
  const client = await pool.connect();
  let vector: Row[];
  let keyword: Row[];
  try {
    await client.query("BEGIN");
    vector = await vectorList(client, model, questionVector, params.site ?? null, params.setting);
    keyword = await keywordList(client, params.question, params.site ?? null, params.setting);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  const byId = new Map([...vector, ...keyword].map((r) => [r.chunk_id, r]));
  const fused = reciprocalRankFusion([vector.map((r) => r.chunk_id), keyword.map((r) => r.chunk_id)]);
  const all = fused.map(({ id, score, ranks }) => {
    const r = byId.get(id)!;
    return { chunkId: id, site: r.site, documentKey: r.document_key, version: r.version, url: r.url, title: r.title, headingPath: r.heading_path, text: r.text, contentHash: r.content_hash, vectorRank: ranks[0]!, keywordRank: ranks[1]!, score };
  });
  const results = dropSameText(all).slice(0, params.k);
  log.info("hybrid search", {
    site: params.site ?? "all",
    setting: params.setting,
    vectorHits: vector.length,
    keywordHits: keyword.length,
    sameTextDropped: all.length - dropSameText(all).length,
    returned: results.length,
    embedMs,
    searchMs: Date.now() - embeddedAt,
  });
  return results;
}
