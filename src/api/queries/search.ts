import { SEARCH_CONFIG } from "../../crawler/documentStore.js";
import type { Pool } from "../../shared/db.js";
import { createLogger } from "../../shared/logger.js";
import { encodeDocumentId } from "../documentId.js";
import type { SearchResult } from "../schemas.js";

const log = createLogger("search");

/**
 * Keyword search (ADR-012): Postgres full-text search over each document's
 * latest version, never `LIKE '%term%'`.
 *
 * The query, step by step:
 * 1. websearch_to_tsquery turns what the user typed into a search query by the
 *    same English rules the versions were indexed with ("learning" finds
 *    "learn"); it understands "a phrase", `or` and -excluded, and never fails
 *    on odd input.
 * 2. `search_vector @@ query` is answered by the GIN index (migration 006):
 *    the index lists the versions holding each word, so no row is read
 *    unless it matches.
 * 3. Only the latest version of each document counts: a match whose document
 *    has a newer version is dropped (one probe of the versions' unique index),
 *    and so is a document whose latest version is a removal marker (it has no
 *    words to match).
 * 4. ts_rank scores each match (title words weigh more: weight A); the order
 *    is score, then the newest row, so page numbers (ADR-014) always cut the
 *    same list.
 * 5. ts_headline builds the snippet, only for the rows on the page.
 */

/** Marks ts_headline puts around each matched word: private-use characters, which page text never holds. */
const MARK_START = "\u{E000}";
const MARK_STOP = "\u{E001}";
const HEADLINE_OPTIONS = `StartSel=${MARK_START}, StopSel=${MARK_STOP}, MaxWords=35, MinWords=15, MaxFragments=2, FragmentDelimiter=" … "`;

export interface SearchParams {
  q: string;
  site?: string;
  page: number;
  limit: number;
}

interface HitRow {
  total: number;
  site: string | null;
  document_key: string | null;
  version: number | null;
  url: string | null;
  title: string | null;
  crawled_at: Date | null;
  rank: number | null;
  headline: string | null;
}

export async function searchDocuments(pool: Pool, params: SearchParams): Promise<SearchResult> {
  const startedAt = Date.now();
  const { rows } = await pool.query<HitRow>(
    `WITH query AS (
       SELECT websearch_to_tsquery($1::regconfig, $2) AS q
     ),
     matches AS (
       SELECT v.id, v.site, v.document_key, v.version, v.url, v.title, v.crawled_at,
              ts_rank(v.search_vector, query.q) AS rank
         FROM versions v, query
        WHERE v.search_vector @@ query.q
          AND NOT v.removed
          AND ($3::text IS NULL OR v.site = $3)
          AND NOT EXISTS (
                SELECT 1 FROM versions newer
                 WHERE newer.site = v.site AND newer.document_key = v.document_key AND newer.version > v.version)
     ),
     counted AS (SELECT count(*)::int AS total FROM matches),
     page AS (
       SELECT * FROM matches ORDER BY rank DESC, id DESC LIMIT $4 OFFSET $5
     )
     -- LEFT JOIN: a page past the end still returns one row, with the total.
     SELECT counted.total, page.site, page.document_key, page.version, page.url, page.title, page.crawled_at, page.rank,
            ts_headline($1::regconfig, body.text, query.q, $6) AS headline
       FROM counted
       CROSS JOIN query
       LEFT JOIN page ON true
       LEFT JOIN LATERAL (
            SELECT string_agg(b.text, E'\\n' ORDER BY b.position) AS text FROM blocks b WHERE b.version_id = page.id) body ON true
      ORDER BY page.rank DESC, page.id DESC`,
    [SEARCH_CONFIG, params.q, params.site ?? null, params.limit, (params.page - 1) * params.limit, HEADLINE_OPTIONS],
  );
  const total = rows[0]?.total ?? 0;
  const items = rows
    .filter((row) => row.site !== null)
    .map((row) => ({
      id: encodeDocumentId(row.site!, row.document_key!),
      site: row.site!,
      documentKey: row.document_key!,
      url: row.url!,
      title: row.title!,
      version: row.version!,
      crawledAt: row.crawled_at!.toISOString(),
      rank: Math.round(row.rank! * 10_000) / 10_000,
      snippet: snippetHtml(row.headline ?? ""),
    }));
  log.debug("search", { q: params.q, site: params.site, page: params.page, total, returned: items.length, ms: Date.now() - startedAt });
  return { q: params.q, site: params.site ?? null, page: params.page, limit: params.limit, total, items };
}

/**
 * ts_headline's passage as safe HTML: the page's own text is escaped (it may
 * hold "<script>"), then the marks around each matched word become
 * <mark>...</mark>. Line breaks between blocks become spaces.
 */
export function snippetHtml(headline: string): string {
  return escapeHtml(headline.replace(/\s+/g, " ").trim()).replaceAll(MARK_START, "<mark>").replaceAll(MARK_STOP, "</mark>");
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

/** For the tests: the marks ts_headline is told to use. */
export const HEADLINE_MARKS = { start: MARK_START, stop: MARK_STOP };
