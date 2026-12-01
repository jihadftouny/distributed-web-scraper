import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import type { FetchResult } from "./types.js";

const log = createLogger("store");

/** Where raw pages go. The crawler only knows this interface, so a dry run can swap the database out. */
export interface PageStore {
  savePage(siteId: string, page: FetchResult): Promise<void>;
}

/**
 * Raw pages in Postgres, one row per URL.
 *
 * Idempotent: the URL column is UNIQUE, and a save of a URL that is already
 * there updates that row (ON CONFLICT ... DO UPDATE) instead of adding a
 * second one. So when a job runs twice (M3: a worker is killed mid-job and
 * another worker repeats it), the table ends up the same as if it ran once.
 * The latest download wins; M5's versioning keeps the history of the cleaned
 * documents.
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
}

/** --dry-run: crawl without a database; pages are logged, not saved. */
export class DryRunPageStore implements PageStore {
  async savePage(siteId: string, page: FetchResult): Promise<void> {
    log.info("dry run: page not saved", { site: siteId, url: page.requestedUrl, status: page.status });
  }
}

/** Postgres TEXT can't hold the NUL character; a page containing one would fail to save. */
function stripNulBytes(html: string, url: string): string {
  if (!html.includes("\u0000")) return html;
  log.warn("page contained NUL characters; removed before saving", { url });
  return html.split("\u0000").join("");
}
