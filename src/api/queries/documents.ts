import type { Pool } from "../../shared/db.js";
import { createLogger } from "../../shared/logger.js";
import { encodeDocumentId, type DocumentRef } from "../documentId.js";
import type { Block, DocumentDetail, DocumentList, DocumentSummary, RawPage, VersionList } from "../schemas.js";

const log = createLogger("documents-api");

/**
 * Reading the cleaned documents (ADR-008 to ADR-010): the list, one document
 * with its blocks and links, its version history, and the raw page it came
 * from. Read-only: the workers are the only writers.
 */

export interface DocumentFilter {
  site?: string;
  /** true: only documents whose latest version is a removal marker; false: only current ones. */
  removed?: boolean;
  /** Keyset paging: continue after this document. */
  after?: DocumentRef;
  limit: number;
}

interface LatestRow {
  site: string;
  document_key: string;
  version: number;
  url: string;
  title: string;
  removed: boolean;
  course_code: string | null;
  crawled_at: Date;
}

/**
 * The documents list, one page, each document at its latest version, in
 * (site, document key) order.
 *
 * Keyset paging (ADR-014): every document has a version 1 (rows are only
 * added), so the query walks the version-1 rows in (site, key) order on the
 * UNIQUE (site, document_key, version) index, starting right after the last
 * document of the previous page, and fetches each one's latest version from
 * the same index. It stops once the page is full: deep pages cost the same
 * as the first, and a document saved between two pages can't make another
 * one repeat or go missing.
 */
export async function listDocuments(pool: Pool, filter: DocumentFilter): Promise<DocumentList> {
  const params: unknown[] = [];
  const where = ["first.version = 1"];
  if (filter.site !== undefined) {
    params.push(filter.site);
    where.push(`first.site = $${params.length}`);
  }
  if (filter.after !== undefined) {
    params.push(filter.after.site, filter.after.documentKey);
    where.push(`(first.site, first.document_key) > ($${params.length - 1}, $${params.length})`);
  }
  if (filter.removed !== undefined) {
    params.push(filter.removed);
    where.push(`latest.removed = $${params.length}`);
  }
  // One more than the page: if it comes back, there is a next page.
  params.push(filter.limit + 1);

  const { rows } = await pool.query<LatestRow>(
    `SELECT latest.site, latest.document_key, latest.version, latest.url, latest.title, latest.removed, latest.course_code, latest.crawled_at
       FROM versions first
      CROSS JOIN LATERAL (
            SELECT v.site, v.document_key, v.version, v.url, v.title, v.removed, v.course_code, v.crawled_at
              FROM versions v
             WHERE v.site = first.site AND v.document_key = first.document_key
             ORDER BY v.version DESC
             LIMIT 1) latest
      WHERE ${where.join(" AND ")}
      ORDER BY first.site, first.document_key
      LIMIT $${params.length}`,
    params,
  );
  const items = rows.slice(0, filter.limit).map(toSummary);
  const nextAfter = rows.length > filter.limit ? items.at(-1)!.id : null;
  log.debug("documents page", { site: filter.site, removed: filter.removed, after: filter.after?.documentKey, returned: items.length, more: nextAfter !== null });
  return { items, nextAfter };
}

/** One document at its latest version, or at `version`; null if there is no such document or version. */
export async function getDocument(pool: Pool, ref: DocumentRef, version?: number): Promise<DocumentDetail | null> {
  const { rows } = await pool.query<
    LatestRow & { id: string; content_hash: string | null; page_id: string | null; latest_version: number }
  >(
    `SELECT v.id, v.site, v.document_key, v.version, v.url, v.title, v.content_hash, v.removed, v.course_code, v.crawled_at,
            p.id AS page_id,
            (SELECT max(all_v.version) FROM versions all_v WHERE all_v.site = v.site AND all_v.document_key = v.document_key) AS latest_version
       FROM versions v
       LEFT JOIN pages_raw p ON p.url = v.url
      WHERE v.site = $1 AND v.document_key = $2 AND ($3::int IS NULL OR v.version = $3)
      ORDER BY v.version DESC
      LIMIT 1`,
    [ref.site, ref.documentKey, version ?? null],
  );
  const row = rows[0];
  if (!row) return null;

  // Its blocks and its links: one query each, never one per block (the N+1 trap, ADR-009).
  const [blocks, links] = await Promise.all([
    pool.query<{ type: Block["type"]; heading_level: number | null; text: string; table_header: string[] | null; table_rows: string[][] | null }>(
      "SELECT type, heading_level, text, table_header, table_rows FROM blocks WHERE version_id = $1 ORDER BY position",
      [row.id],
    ),
    pool.query<{ target_url: string; link_text: string }>("SELECT target_url, link_text FROM links WHERE version_id = $1 ORDER BY position", [row.id]),
  ]);
  log.debug("document read", { site: ref.site, key: ref.documentKey, version: row.version, blocks: blocks.rowCount, links: links.rowCount });
  return {
    ...toSummary(row),
    latestVersion: row.latest_version,
    contentHash: row.content_hash,
    pageId: row.page_id === null ? null : Number(row.page_id),
    blocks: blocks.rows.map((block) => ({ type: block.type, level: block.heading_level, text: block.text, header: block.table_header, rows: block.table_rows })),
    links: links.rows.map((link) => ({ targetUrl: link.target_url, text: link.link_text })),
  };
}

/** Every version of one document, newest first; null if there is no such document. */
export async function listVersions(pool: Pool, ref: DocumentRef): Promise<VersionList | null> {
  const { rows } = await pool.query<{
    version: number;
    title: string;
    url: string;
    removed: boolean;
    content_hash: string | null;
    crawled_at: Date;
    block_count: number;
  }>(
    `SELECT v.version, v.title, v.url, v.removed, v.content_hash, v.crawled_at,
            (SELECT count(*) FROM blocks b WHERE b.version_id = v.id)::int AS block_count
       FROM versions v
      WHERE v.site = $1 AND v.document_key = $2
      ORDER BY v.version DESC`,
    [ref.site, ref.documentKey],
  );
  if (rows.length === 0) return null;
  return {
    id: encodeDocumentId(ref.site, ref.documentKey),
    site: ref.site,
    documentKey: ref.documentKey,
    versions: rows.map((row) => ({
      version: row.version,
      title: row.title,
      url: row.url,
      removed: row.removed,
      contentHash: row.content_hash,
      crawledAt: row.crawled_at.toISOString(),
      blockCount: row.block_count,
    })),
  };
}

/** A raw page (pages_raw: the latest download of one URL) with its fetch details; null if there is none. */
export async function getRawPage(pool: Pool, id: number): Promise<RawPage | null> {
  const { rows } = await pool.query<{
    id: string;
    url: string;
    site: string;
    final_url: string;
    status_code: number;
    content_type: string | null;
    etag: string | null;
    last_modified: string | null;
    html: string;
    bytes: number;
    render_mode: RawPage["renderMode"];
    fetched_at: Date;
    duration_ms: number;
  }>(
    `SELECT id, url, site, final_url, status_code, content_type, etag, last_modified, html, bytes, render_mode, fetched_at, duration_ms
       FROM pages_raw WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    url: row.url,
    site: row.site,
    finalUrl: row.final_url,
    statusCode: row.status_code,
    contentType: row.content_type,
    etag: row.etag,
    lastModified: row.last_modified,
    bytes: row.bytes,
    renderMode: row.render_mode,
    fetchedAt: row.fetched_at.toISOString(),
    durationMs: row.duration_ms,
    html: row.html,
  };
}

function toSummary(row: LatestRow): DocumentSummary {
  return {
    id: encodeDocumentId(row.site, row.document_key),
    site: row.site,
    documentKey: row.document_key,
    version: row.version,
    url: row.url,
    title: row.title,
    removed: row.removed,
    courseCode: row.course_code,
    crawledAt: row.crawled_at.toISOString(),
  };
}
