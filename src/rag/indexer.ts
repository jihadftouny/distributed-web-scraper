import { toExportDocument, type ExportDocument, type VersionRow } from "../export/export.js";
import { instructorNamesIn, nameMatcher, redactInstructorNames, SITES_WITHOUT_INSTRUCTOR_NAMES, type NameMatcher } from "../export/redact.js";
import type { EmbeddingModel, ModelUsage } from "../models/types.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { chunkDocument, type Chunk, type ChunkSetting } from "./chunk.js";
import { CURRENT_VERSION_SQL } from "./current.js";

const log = createLogger("indexer");

/**
 * Indexing one version (the brief's re-indexing: only the page that changed
 * is re-chunked and re-embedded). Runs inside a queued job (worker/modelJobs.ts).
 *
 *   1. read the version; skip it unless it is current (rag/current.ts);
 *   2. Stanford: instructors' names out of the text (ADR-025, the export's own code);
 *   3. cut it into chunks (ADR-022);
 *   4. the cache: only texts whose hash has no vector yet for this model are embedded;
 *   5. write the new vectors, then the chunks, so a chunk never exists without its vector.
 *
 * Safe to run twice (ADR-004): a version already chunked for this setting is
 * left as it is, and a vector already stored is never written again.
 */

export interface IndexResult {
  versionId: string;
  setting: ChunkSetting;
  outcome: "indexed" | "already-indexed" | "not-current";
  chunks: number;
  cacheHits: number;
  embedded: number;
  costUsd: number;
  durationMs: number;
}

/** Saves one call's usage for the cost report. */
export async function recordUsage(pool: Pick<Pool, "query">, purpose: string, usage: ModelUsage): Promise<void> {
  await pool.query(
    `INSERT INTO model_calls (purpose, provider, model, kind, items, input_tokens, output_tokens, tokens_estimated, cost_usd, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [purpose, usage.provider, usage.model, usage.kind, usage.items, usage.inputTokens, usage.outputTokens, usage.estimated, usage.costUsd, usage.durationMs],
  );
}

export const toVectorLiteral = (vector: number[]): string => `[${vector.join(",")}]`;

interface BlockRow {
  version_id: string;
  type: "heading" | "paragraph" | "list" | "table";
  heading_level: number | null;
  text: string;
  table_header: string[] | null;
  table_rows: string[][] | null;
}
interface LinkRow {
  version_id: string;
  target_url: string;
  link_text: string;
}

/** Versions with their blocks and links, in the export's shape (the redaction works on that shape). */
async function loadDocuments(pool: Pool, where: string, params: unknown[]): Promise<ExportDocument[]> {
  const { rows } = await pool.query<VersionRow>(
    `SELECT v.id, v.site, v.document_key, v.version, v.url, v.title, v.course_code, v.content_hash, v.removed, v.crawled_at FROM versions v WHERE ${where} ORDER BY v.id`,
    params,
  );
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [blocks, links] = await Promise.all([
    pool.query<BlockRow>("SELECT version_id, type, heading_level, text, table_header, table_rows FROM blocks WHERE version_id = ANY($1::bigint[]) ORDER BY version_id, position", [ids]),
    pool.query<LinkRow>("SELECT version_id, target_url, link_text FROM links WHERE version_id = ANY($1::bigint[]) ORDER BY version_id, position", [ids]),
  ]);
  const group = <T extends { version_id: string }>(items: T[]): Map<string, T[]> => {
    const map = new Map<string, T[]>();
    for (const item of items) map.set(item.version_id, [...(map.get(item.version_id) ?? []), item]);
    return map;
  };
  const blocksOf = group(blocks.rows);
  const linksOf = group(links.rows);
  return rows.map((row) => toExportDocument(row, blocksOf.get(row.id) ?? [], linksOf.get(row.id) ?? []));
}

/**
 * The names the site lists, over all its current documents (a name listed on
 * one course can appear in another's prose). Kept a few minutes per process:
 * every Stanford job would otherwise read all 107 courses again.
 */
const matchers = new Map<string, { at: number; matcher: NameMatcher | null }>();
async function siteMatcher(pool: Pool, site: string): Promise<NameMatcher | null> {
  const cached = matchers.get(site);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.matcher;
  const docs = await loadDocuments(pool, `v.site = $1 AND ${CURRENT_VERSION_SQL}`, [site]);
  const names = instructorNamesIn(docs);
  const matcher = nameMatcher(names);
  matchers.set(site, { at: Date.now(), matcher });
  log.info("instructor names read for removal", { site, documents: docs.length, names: names.length });
  return matcher;
}

/** The chunks of one stored version, people removed where the site requires it (pure apart from the read). */
export async function chunksForVersion(pool: Pool, doc: ExportDocument, setting: ChunkSetting): Promise<Chunk[]> {
  let source = doc;
  if (SITES_WITHOUT_INSTRUCTOR_NAMES.has(doc.site)) {
    const redaction = redactInstructorNames(doc, await siteMatcher(pool, doc.site));
    source = redaction.document;
    log.debug("names removed before chunking", { key: doc.documentKey, blocksDropped: redaction.blocksDropped, namesReplaced: redaction.namesReplaced, emailsRemoved: redaction.emailsRemoved });
  }
  return chunkDocument({ title: source.title, courseCode: source.courseCode, blocks: source.blocks }, setting);
}

/** Vectors for the texts the cache doesn't hold yet; returns how many were hits. */
export async function embedMissing(pool: Pool, embedder: EmbeddingModel, chunks: Pick<Chunk, "text" | "contentHash">[], purpose: string): Promise<{ hits: number; embedded: number; costUsd: number }> {
  const unique = new Map(chunks.map((c) => [c.contentHash, c.text]));
  const { rows } = await pool.query<{ content_hash: string }>("SELECT content_hash FROM embeddings WHERE model = $1 AND content_hash = ANY($2::text[])", [embedder.model, [...unique.keys()]]);
  const have = new Set(rows.map((r) => r.content_hash));
  const missing = [...unique].filter(([hash]) => !have.has(hash));
  log.info("embedding cache", { model: embedder.model, texts: unique.size, hits: have.size, misses: missing.length });
  if (missing.length === 0) return { hits: have.size, embedded: 0, costUsd: 0 };
  const { vectors, usage } = await embedder.embed(
    missing.map(([, text]) => text),
    "document",
  );
  await recordUsage(pool, purpose, usage);
  log.info("embedded", { model: embedder.model, texts: missing.length, inputTokens: usage.inputTokens, estimated: usage.estimated, costUsd: usage.costUsd.toFixed(6), ms: usage.durationMs });
  for (let i = 0; i < missing.length; i += 200) {
    const part = missing.slice(i, i + 200);
    const values = part.map((_, j) => `($1, $${j * 2 + 2}, $${j * 2 + 3}::vector)`).join(", ");
    await pool.query(`INSERT INTO embeddings (model, content_hash, embedding) VALUES ${values} ON CONFLICT DO NOTHING`, [
      embedder.model,
      ...part.flatMap(([hash], j) => [hash, toVectorLiteral(vectors[i + j]!)]),
    ]);
  }
  return { hits: have.size, embedded: missing.length, costUsd: usage.costUsd };
}

export async function indexVersion(pool: Pool, embedder: EmbeddingModel, versionId: string, setting: ChunkSetting): Promise<IndexResult> {
  const startedAt = Date.now();
  const result = (outcome: IndexResult["outcome"], rest: Partial<IndexResult> = {}): IndexResult => {
    const r: IndexResult = { versionId, setting, outcome, chunks: 0, cacheHits: 0, embedded: 0, costUsd: 0, durationMs: Date.now() - startedAt, ...rest };
    log.info("version indexed", { ...r, costUsd: r.costUsd.toFixed(6) });
    return r;
  };
  const [doc] = await loadDocuments(pool, `v.id = $1 AND ${CURRENT_VERSION_SQL}`, [versionId]);
  if (!doc) return result("not-current");
  const existing = await pool.query<{ n: string }>("SELECT count(*) AS n FROM chunks WHERE version_id = $1 AND setting = $2", [versionId, setting]);
  if (Number(existing.rows[0]!.n) > 0) return result("already-indexed", { chunks: Number(existing.rows[0]!.n) });

  const chunks = await chunksForVersion(pool, doc, setting);
  log.debug("chunked", { key: doc.documentKey, version: doc.version, setting, chunks: chunks.length, tokens: chunks.reduce((n, c) => n + c.tokenCount, 0) });
  const cache = await embedMissing(pool, embedder, chunks, "index");
  if (chunks.length > 0) {
    const cols = 6;
    const values = chunks.map((_, i) => `(${Array.from({ length: cols }, (__, c) => `$${i * cols + c + 1}`).join(", ")})`).join(", ");
    await pool.query(
      `INSERT INTO chunks (version_id, setting, position, heading_path, text, token_count, content_hash)
       SELECT x.version_id::bigint, $${chunks.length * cols + 1}::smallint, x.position::int, x.heading_path::text[], x.text, x.token_count::int, x.content_hash
         FROM (VALUES ${values}) AS x(version_id, position, heading_path, text, token_count, content_hash)
       ON CONFLICT (version_id, setting, position) DO NOTHING`,
      [...chunks.flatMap((c) => [versionId, c.position, c.headingPath, c.text, c.tokenCount, c.contentHash]), setting],
    );
  }
  return result("indexed", { chunks: chunks.length, cacheHits: cache.hits, embedded: cache.embedded, costUsd: cache.costUsd });
}

/** Current versions of these sites with no chunks yet for the setting: what an index run has left to do. */
export async function versionsToIndex(pool: Pool, sites: string[], setting: ChunkSetting, limit?: number): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT v.id FROM versions v
      WHERE v.site = ANY($1::text[]) AND ${CURRENT_VERSION_SQL}
        AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.version_id = v.id AND c.setting = $2)
      ORDER BY v.site, v.id ${limit ? `LIMIT ${Number(limit)}` : ""}`,
    [sites, setting],
  );
  return rows.map((r) => r.id);
}

export interface Estimate {
  documents: number;
  chunks: number;
  uniqueTexts: number;
  alreadyEmbedded: number;
  tokensToEmbed: number;
  costUsd: number;
}

/** What indexing these sites would embed and cost, with no model call (chunking runs for real; the cache is read). */
export async function estimateIndexing(pool: Pool, model: string, sites: string[], settings: ChunkSetting[], pricePerMillion: number): Promise<Estimate> {
  const docs = await loadDocuments(pool, `v.site = ANY($1::text[]) AND ${CURRENT_VERSION_SQL}`, [sites]);
  const texts = new Map<string, number>();
  let chunks = 0;
  for (const setting of settings) {
    for (const doc of docs) {
      for (const chunk of await chunksForVersion(pool, doc, setting)) {
        chunks++;
        texts.set(chunk.contentHash, chunk.tokenCount);
      }
    }
  }
  const { rows } = await pool.query<{ content_hash: string }>("SELECT content_hash FROM embeddings WHERE model = $1 AND content_hash = ANY($2::text[])", [model, [...texts.keys()]]);
  const have = new Set(rows.map((r) => r.content_hash));
  const tokensToEmbed = [...texts].filter(([h]) => !have.has(h)).reduce((n, [, t]) => n + t, 0);
  const estimate = { documents: docs.length, chunks, uniqueTexts: texts.size, alreadyEmbedded: have.size, tokensToEmbed, costUsd: (tokensToEmbed * pricePerMillion) / 1_000_000 };
  log.info("indexing estimate", { model, sites: sites.join(","), settings: settings.join(","), ...estimate, costUsd: estimate.costUsd.toFixed(4) });
  return estimate;
}
