import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import type { FetchResult, RenderMode } from "./types.js";

const log = createLogger("store");

/** What a site sent to tell later visits whether the page changed (ADR-008). */
export interface Validators {
  etag: string | null;
  lastModified: string | null;
}

/** Where raw pages go. The crawler only knows this interface, so a dry run can swap the database out. */
export interface PageStore {
  savePage(siteId: string, page: FetchResult): Promise<void>;
  /** The saved copy's ETag and Last-Modified, sent back on the next visit; null when there is no successful copy with either. */
  savedValidators(url: string): Promise<Validators | null>;
  /** The saved copy, as it was downloaded: what a 304 ("not modified") answer refers to. */
  loadPage(url: string): Promise<FetchResult | null>;
}

/**
 * Raw pages in Postgres, one row per URL.
 *
 * Idempotent: the URL column is UNIQUE, and a save of a URL that is already
 * there updates that row (ON CONFLICT ... DO UPDATE) instead of adding a
 * second one. So when a job runs twice (M3: a worker is killed mid-job and
 * another worker repeats it), the table ends up the same as if it ran once.
 * The latest download wins; the versions table keeps the history of the
 * cleaned documents (ADR-008). A 304 answer doesn't touch the row: nothing
 * new was downloaded.
 */
export class PgPageStore implements PageStore {
  constructor(private readonly pool: Pool) {}

  async savePage(siteId: string, page: FetchResult): Promise<void> {
    const html = stripNulBytes(page.body, page.requestedUrl);
    await this.pool.query(
      `INSERT INTO pages_raw
         (url, site, final_url, status_code, content_type, etag, last_modified, html, bytes, render_mode, fetched_at, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (url) DO UPDATE SET
         final_url = EXCLUDED.final_url,
         status_code = EXCLUDED.status_code,
         content_type = EXCLUDED.content_type,
         etag = EXCLUDED.etag,
         last_modified = EXCLUDED.last_modified,
         html = EXCLUDED.html,
         bytes = EXCLUDED.bytes,
         render_mode = EXCLUDED.render_mode,
         fetched_at = EXCLUDED.fetched_at,
         duration_ms = EXCLUDED.duration_ms`,
      [
        page.requestedUrl,
        siteId,
        page.finalUrl,
        page.status,
        page.contentType,
        page.etag,
        page.lastModified,
        html,
        Buffer.byteLength(html),
        page.mode,
        page.fetchedAt,
        page.durationMs,
      ],
    );
    log.debug("saved", { url: page.requestedUrl, status: page.status });
  }

  async savedValidators(url: string): Promise<Validators | null> {
    // Only a successful copy: a saved 404 page's ETag says nothing about the real page.
    const { rows } = await this.pool.query<{ etag: string | null; last_modified: string | null }>(
      `SELECT etag, last_modified FROM pages_raw
        WHERE url = $1 AND status_code BETWEEN 200 AND 299 AND (etag IS NOT NULL OR last_modified IS NOT NULL)`,
      [url],
    );
    const row = rows[0];
    return row ? { etag: row.etag, lastModified: row.last_modified } : null;
  }

  async loadPage(url: string): Promise<FetchResult | null> {
    const { rows } = await this.pool.query<{
      final_url: string;
      status_code: number;
      content_type: string | null;
      etag: string | null;
      last_modified: string | null;
      html: string;
      render_mode: RenderMode;
      fetched_at: Date;
      duration_ms: number;
    }>(
      "SELECT final_url, status_code, content_type, etag, last_modified, html, render_mode, fetched_at, duration_ms FROM pages_raw WHERE url = $1",
      [url],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      requestedUrl: url,
      finalUrl: row.final_url,
      status: row.status_code,
      contentType: row.content_type,
      etag: row.etag,
      lastModified: row.last_modified,
      retryAfter: null,
      body: row.html,
      fetchedAt: row.fetched_at,
      durationMs: row.duration_ms,
      mode: row.render_mode,
      redirects: 0,
    };
  }
}

/** --dry-run: crawl without a database; pages are logged, not saved, and nothing is ever "saved before". */
export class DryRunPageStore implements PageStore {
  async savePage(siteId: string, page: FetchResult): Promise<void> {
    log.info("dry run: page not saved", { site: siteId, url: page.requestedUrl, status: page.status });
  }

  async savedValidators(): Promise<Validators | null> {
    return null;
  }

  async loadPage(): Promise<FetchResult | null> {
    return null;
  }
}

/** Postgres TEXT can't hold the NUL character; a page containing one would fail to save. */
function stripNulBytes(html: string, url: string): string {
  if (!html.includes("\u0000")) return html;
  log.warn("page contained NUL characters; removed before saving", { url });
  return html.split("\u0000").join("");
}
