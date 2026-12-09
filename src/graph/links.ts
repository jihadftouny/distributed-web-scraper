import { toVectorLiteral } from "../rag/indexer.js";
import { CURRENT_VERSION_SQL } from "../rag/current.js";
import type { RetrievedChunk } from "../rag/retrieve.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { inTransaction } from "./pipeline.js";

const log = createLogger("graph-links");

/**
 * Bonus 2, link-table edges (Track 1; Jihad, Dec 9, 2026: kept only if it
 * helps, otherwise left built and off). Phase 1's links table becomes extra
 * edges: a Page node for each page (key: site and lower-cased URL) and a
 * LINKS_TO edge from a page to every page of the same site it links to
 * (graph/ontology.md, "Bonus types"). Built from the latest version of each
 * page, no model call; each edge's evidence is the source page's chunk that
 * holds the link text (or its first chunk), the link text as its span; each
 * Page node has the same evidence from the links that name it.
 *
 * Page and LINKS_TO are not part of the extraction ontology: the model is
 * never asked for them (graph/ontology.ts stays as it is).
 *
 * Retrieval (GraphRAG mode, LINK_EDGES=on, off by default): after the usual
 * walk, the pages the sources come from are followed one LINKS_TO hop to the
 * pages they link to (same sites as the question); the chunk of those pages
 * closest to the question (by embedding) is added as a source, at most
 * LINK_CHUNKS (default 2) of them, each with its LINKS_TO fact.
 *
 * Measured Dec 9 (ADR-036), GraphRAG twice: 72% and 77% with it against 80%
 * and 78% without (several universities 67% to 50% and 58%), so it stays
 * built and off. The Page nodes and LINKS_TO edges stay in the graph; with
 * LINK_EDGES off no retrieval step reaches them (seeds are Course, Program,
 * Department, Instructor or Topic nodes, and no other edge touches a Page).
 * A page's new version drops its links' evidence like any other, so the
 * command is run again after a crawl.
 */

export const PAGE_KEY_SQL = (site: string, url: string) => `${site} || ':' || lower(rtrim(${url}, '/'))`;

/** LINK_EDGES and LINK_CHUNKS (pure). */
export function linkSettings(env: NodeJS.ProcessEnv = process.env): { on: boolean; chunks: number } {
  const mode = (env.LINK_EDGES ?? "").trim().toLowerCase();
  if (mode !== "" && mode !== "off" && mode !== "on") throw new Error(`LINK_EDGES is on or off, not "${env.LINK_EDGES}"`);
  const chunks = Number(env.LINK_CHUNKS ?? "2");
  if (!Number.isInteger(chunks) || chunks < 1) throw new Error(`LINK_CHUNKS must be a whole number of at least 1, not "${env.LINK_CHUNKS}"`);
  return { on: mode === "on", chunks };
}

/** The latest, not removed version of each document (Yale's subject pages included: they hold the links). */
const LATEST_SQL = `NOT v.removed AND NOT EXISTS (SELECT 1 FROM versions newer WHERE newer.site = v.site AND newer.document_key = v.document_key AND newer.version > v.version)`;

/** Builds (or rebuilds) the Page nodes and LINKS_TO edges for these sites, in one transaction. Idempotent. */
export async function buildLinkEdges(pool: Pool, sites: readonly string[]): Promise<{ pages: number; edges: number; evidence: number; skippedNoChunk: number; ms: number }> {
  const startedAt = Date.now();
  // CREATE TABLE AS takes no bind parameters: the site names go in as a literal, so they are checked first.
  if (sites.some((s) => !/^[a-z0-9-]+$/.test(s))) throw new Error(`a site name that isn't plain: ${sites.join(",")}`);
  const out = await inTransaction(pool, async (client) => {
    await client.query("DELETE FROM kg_node WHERE type = 'Page' AND split_part(key, ':', 1) = ANY($1::text[])", [[...sites]]);
    await client.query(`
      CREATE TEMP TABLE link_pairs ON COMMIT DROP AS
      SELECT DISTINCT ON (s.site, lower(rtrim(s.url, '/')), lower(rtrim(l.target_url, '/')))
             s.site, s.url AS src_url, l.target_url AS dst_url, l.link_text
        FROM links l JOIN versions s ON s.id = l.version_id
       WHERE s.site = ANY($1::text[]) AND ${LATEST_SQL.replace(/\bv\./g, "s.")}
         AND lower(rtrim(l.target_url, '/')) <> lower(rtrim(s.url, '/'))
         AND EXISTS (SELECT 1 FROM versions v WHERE v.site = s.site AND lower(rtrim(v.url, '/')) = lower(rtrim(l.target_url, '/')) AND ${LATEST_SQL})
       ORDER BY s.site, lower(rtrim(s.url, '/')), lower(rtrim(l.target_url, '/')), length(l.link_text) DESC`.replace("$1::text[]", `'{${sites.join(",")}}'::text[]`));
    // The evidence: a current setting-1 chunk at the source URL holding the link text, else its first one.
    await client.query(`
      CREATE TEMP TABLE link_rows ON COMMIT DROP AS
      SELECT p.*, ch.chunk_id, ch.version_id, ch.document_key, ch.version
        FROM link_pairs p
        JOIN LATERAL (
          SELECT c.id AS chunk_id, v.id AS version_id, v.document_key, v.version
            FROM chunks c JOIN versions v ON v.id = c.version_id
           WHERE c.setting = 1 AND v.site = p.site AND lower(rtrim(v.url, '/')) = lower(rtrim(p.src_url, '/')) AND ${CURRENT_VERSION_SQL}
           ORDER BY (p.link_text <> '' AND position(lower(p.link_text) IN lower(c.text)) > 0) DESC, v.id, c.position
           LIMIT 1) ch ON true`);
    const skipped = await client.query<{ n: string }>("SELECT (SELECT count(*) FROM link_pairs) - (SELECT count(*) FROM link_rows) AS n");
    const pages = await client.query(`
      INSERT INTO kg_node (type, key, name, props)
      SELECT DISTINCT ON (k) 'Page', k, coalesce(t.title, u), jsonb_build_object('url', u)
        FROM (SELECT site, src_url AS u, ${PAGE_KEY_SQL("site", "src_url")} AS k FROM link_rows
              UNION ALL SELECT site, dst_url, ${PAGE_KEY_SQL("site", "dst_url")} FROM link_rows) x
        LEFT JOIN LATERAL (SELECT v.title FROM versions v WHERE v.site = x.site AND lower(rtrim(v.url, '/')) = lower(rtrim(x.u, '/')) AND v.course_code IS NULL ORDER BY v.version DESC LIMIT 1) t ON true
       ORDER BY k
      ON CONFLICT (type, key) DO NOTHING`);
    const edges = await client.query(`
      INSERT INTO kg_edge (type, src_id, dst_id, props)
      SELECT DISTINCT 'LINKS_TO', s.id, d.id, '{}'::jsonb FROM link_rows r
        JOIN kg_node s ON s.type = 'Page' AND s.key = ${PAGE_KEY_SQL("r.site", "r.src_url")}
        JOIN kg_node d ON d.type = 'Page' AND d.key = ${PAGE_KEY_SQL("r.site", "r.dst_url")}
      ON CONFLICT DO NOTHING`);
    const evidence = await client.query(`
      INSERT INTO kg_evidence (edge_id, site, document_key, document_version, version_id, chunk_id, source_url, span, method)
      SELECT e.id, r.site, r.document_key, r.version, r.version_id, r.chunk_id, r.src_url, left(coalesce(nullif(r.link_text, ''), r.dst_url), 1000), 'selector'
        FROM link_rows r
        JOIN kg_node s ON s.type = 'Page' AND s.key = ${PAGE_KEY_SQL("r.site", "r.src_url")}
        JOIN kg_node d ON d.type = 'Page' AND d.key = ${PAGE_KEY_SQL("r.site", "r.dst_url")}
        JOIN kg_edge e ON e.type = 'LINKS_TO' AND e.src_id = s.id AND e.dst_id = d.id`);
    // Each Page node's own provenance (every node has evidence, ontology.md): the link rows that name it, one per chunk.
    await client.query(`
      INSERT INTO kg_evidence (node_id, site, document_key, document_version, version_id, chunk_id, source_url, span, method)
      SELECT DISTINCT ON (n.id, r.chunk_id) n.id, r.site, r.document_key, r.version, r.version_id, r.chunk_id, r.src_url, left(coalesce(nullif(r.link_text, ''), r.dst_url), 1000), 'selector'
        FROM link_rows r
        JOIN kg_node n ON n.type = 'Page' AND n.key IN (${PAGE_KEY_SQL("r.site", "r.src_url")}, ${PAGE_KEY_SQL("r.site", "r.dst_url")})
       ORDER BY n.id, r.chunk_id`);
    return { pages: pages.rowCount ?? 0, edges: edges.rowCount ?? 0, evidence: evidence.rowCount ?? 0, skippedNoChunk: Number(skipped.rows[0]!.n) };
  });
  const result = { ...out, ms: Date.now() - startedAt };
  log.info("link edges built", { sites: sites.join(","), ...result });
  return result;
}

/** Takes every Page node out (their LINKS_TO edges and evidence go with them). */
export async function removeLinkEdges(pool: Pool): Promise<{ pages: number }> {
  const { rowCount } = await pool.query("DELETE FROM kg_node WHERE type = 'Page'");
  log.info("link edges removed", { pages: rowCount ?? 0 });
  return { pages: rowCount ?? 0 };
}

/**
 * The retrieval step (LINK_EDGES=on): from the pages of the sources, one
 * LINKS_TO hop to pages of the question's sites not already among them; the
 * chunk of each closest to the question; the best `limit`, with the fact that
 * brought each one.
 */
export async function linkedChunks(
  pool: Pool,
  embeddingModel: string,
  vector: number[],
  sources: Pick<RetrievedChunk, "url" | "site">[],
  sites: readonly string[],
  limit: number,
): Promise<{ chunk: RetrievedChunk; fact: string }[]> {
  const startedAt = Date.now();
  const urls = [...new Set(sources.map((s) => `${s.site}:${s.url.toLowerCase().replace(/\/+$/, "")}`))];
  if (urls.length === 0) return [];
  const { rows } = await pool.query<{ chunk_id: string; site: string; document_key: string; version: number; url: string; title: string; heading_path: string[]; text: string; content_hash: string; src_name: string; dst_name: string; distance: number }>(
    `WITH hop AS (
       SELECT DISTINCT ON (d.id) d.id, d.key, d.props->>'url' AS url, s.name AS src_name, d.name AS dst_name
         FROM kg_node s JOIN kg_edge e ON e.src_id = s.id AND e.type = 'LINKS_TO' JOIN kg_node d ON d.id = e.dst_id
        WHERE s.type = 'Page' AND s.key = ANY($1::text[]) AND NOT d.key = ANY($1::text[]) AND split_part(d.key, ':', 1) = ANY($2::text[])
     )
     SELECT DISTINCT ON (h.id) c.id AS chunk_id, v.site, v.document_key, v.version, v.url, v.title, c.heading_path, c.text, c.content_hash, h.src_name, h.dst_name,
            em.embedding <=> $3::vector AS distance
       FROM hop h
       JOIN versions v ON v.site = split_part(h.key, ':', 1) AND lower(rtrim(v.url, '/')) = substr(h.key, length(split_part(h.key, ':', 1)) + 2)
       JOIN chunks c ON c.version_id = v.id AND c.setting = 1
       JOIN embeddings em ON em.model = $4 AND em.content_hash = c.content_hash
      WHERE ${CURRENT_VERSION_SQL}
      ORDER BY h.id, distance`,
    [urls, [...sites], toVectorLiteral(vector), embeddingModel],
  );
  const best = rows.sort((a, b) => a.distance - b.distance).slice(0, limit);
  log.info("linked pages followed", { fromPages: urls.length, linkedPagesWithChunks: rows.length, added: best.length, ms: Date.now() - startedAt });
  return best.map((r) => ({
    chunk: { chunkId: r.chunk_id, site: r.site, documentKey: r.document_key, version: r.version, url: r.url, title: r.title, headingPath: r.heading_path, text: r.text, contentHash: r.content_hash, vectorRank: null, keywordRank: null, score: 0 },
    fact: `${r.src_name} LINKS_TO ${r.dst_name}`,
  }));
}
