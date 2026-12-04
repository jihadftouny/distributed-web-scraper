import type pg from "pg";

import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { searchBody, type CleanDocument } from "./documents.js";

const log = createLogger("documents");

/**
 * The word rules full-text search uses (ADR-012: English, like every site we
 * crawl). The save path and the search query must use the same rules, or a
 * stemmed word saved one way is looked up another way.
 */
export const SEARCH_CONFIG = "english";

export type SaveOutcome =
  /** The content differs from the latest version (or there was none): a new version row. */
  | { outcome: "new-version"; version: number }
  /** Same hash as the latest version: nothing written. A job that runs twice lands here. */
  | { outcome: "unchanged"; version: number }
  | { outcome: "dry-run" };

export type RemovalOutcome =
  /** A new version row marked removed (the old ones stay as they were). */
  | { outcome: "marked-removed"; version: number }
  | { outcome: "already-removed"; version: number }
  /** No document was ever saved under this URL: nothing to mark. */
  | { outcome: "never-saved" }
  | { outcome: "dry-run" };

export interface Rejection {
  site: string;
  url: string;
  documentKey: string;
  reason: string;
  contentHash: string;
  rejectedAt: Date;
}

/** Where cleaned documents go: versions (with their blocks and links), removals, rejections. */
export interface DocumentStore {
  saveVersion(doc: CleanDocument): Promise<SaveOutcome>;
  /** The site answered 404 or 410 for this URL: the document stored under it is marked removed. */
  markRemoved(site: string, url: string, at: Date): Promise<RemovalOutcome>;
  saveRejection(rejection: Rejection): Promise<void>;
}

interface LatestVersion {
  version: number;
  url: string;
  title: string;
  content_hash: string | null;
  removed: boolean;
  course_code: string | null;
}

/** Rows per INSERT: keeps every statement well under Postgres's limit of 65,535 parameters. */
const ROWS_PER_INSERT = 1_000;

/**
 * Documents in Postgres (ADR-008, ADR-009).
 *
 * Every write is safe to repeat (ADR-004: a job may run twice):
 * - a version is written only when its hash differs from the latest one, so
 *   a rerun of the same page finds "unchanged" and writes nothing;
 * - a removal is written only when the latest version isn't removed yet;
 * - a rejection of the same content updates its row (ON CONFLICT).
 *
 * Two workers can hold the same document at once (two Stanford results pages
 * listing the same course, or two crawls of one URL). Each save runs in one
 * transaction that first takes a lock named after the document (a Postgres
 * advisory lock, released at COMMIT), so "read the latest version, then
 * write the next one" is never interleaved. UNIQUE (site, document_key,
 * version) stays behind it: two rows with one version number can't exist.
 * The version row, its blocks and its links are written in the same
 * transaction: a worker killed half-way leaves nothing behind.
 */
export class PgDocumentStore implements DocumentStore {
  constructor(private readonly pool: Pool) {}

  async saveVersion(doc: CleanDocument): Promise<SaveOutcome> {
    return this.inTransaction(async (client) => {
      const latest = await lockAndReadLatest(client, doc.site, doc.documentKey);
      if (latest && !latest.removed && latest.content_hash === doc.contentHash) {
        log.debug("same hash as the latest version: nothing written", { key: doc.documentKey, version: latest.version });
        return { outcome: "unchanged", version: latest.version };
      }
      const version = (latest?.version ?? 0) + 1;
      // The search vector (ADR-012) is built by Postgres in the same INSERT,
      // so a version can never exist without its words, even for a moment.
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO versions (site, document_key, version, url, title, content_hash, removed, course_code, crawled_at, search_vector)
         VALUES ($1, $2, $3, $4, $5, $6, false, $7, $8,
                 setweight(to_tsvector($9::regconfig, $5), 'A') || setweight(to_tsvector($9::regconfig, $10), 'B'))
         RETURNING id`,
        [doc.site, doc.documentKey, version, doc.url, doc.title, doc.contentHash, doc.courseCode, doc.crawledAt, SEARCH_CONFIG, searchBody(doc.blocks)],
      );
      const versionId = rows[0]!.id;
      await insertRows(
        client,
        "blocks",
        ["version_id", "position", "type", "heading_level", "text", "table_header", "table_rows"],
        doc.blocks.map((block, position) => [
          versionId,
          position,
          block.type,
          block.type === "heading" ? block.level : null,
          block.text,
          block.type === "table" ? block.header : null,
          block.type === "table" ? block.rows : null,
        ]),
      );
      await insertRows(
        client,
        "links",
        ["version_id", "position", "target_url", "link_text"],
        doc.links.map((link, position) => [versionId, position, link.targetUrl, link.text]),
      );
      log.debug("version written", { key: doc.documentKey, version, versionId, blocks: doc.blocks.length, links: doc.links.length });
      return { outcome: "new-version", version };
    });
  }

  async markRemoved(site: string, url: string, at: Date): Promise<RemovalOutcome> {
    return this.inTransaction(async (client) => {
      const latest = await lockAndReadLatest(client, site, url);
      if (!latest) return { outcome: "never-saved" };
      if (latest.removed) return { outcome: "already-removed", version: latest.version };
      const version = latest.version + 1;
      // The marker keeps the last title (so a list of documents can still name
      // it) and has no hash, blocks or links: there is no content any more.
      await client.query(
        `INSERT INTO versions (site, document_key, version, url, title, content_hash, removed, course_code, crawled_at)
         VALUES ($1, $2, $3, $4, $5, NULL, true, $6, $7)`,
        [site, url, version, latest.url, latest.title, latest.course_code, at],
      );
      log.debug("removal written", { url, version });
      return { outcome: "marked-removed", version };
    });
  }

  async saveRejection(rejection: Rejection): Promise<void> {
    await this.pool.query(
      `INSERT INTO rejections (site, url, document_key, reason, content_hash, rejected_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (site, url, content_hash) DO UPDATE SET
         document_key = EXCLUDED.document_key,
         reason = EXCLUDED.reason,
         rejected_at = EXCLUDED.rejected_at`,
      [rejection.site, rejection.url, rejection.documentKey, rejection.reason, rejection.contentHash, rejection.rejectedAt],
    );
    log.debug("rejection written", { url: rejection.url, key: rejection.documentKey });
  }

  private async inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch((rollbackError: unknown) => {
        log.warn("rollback failed (the connection is dropped, which rolls back)", { error: rollbackError });
      });
      throw error;
    } finally {
      client.release();
    }
  }
}

/**
 * Takes the document's lock (held until the transaction ends), then reads
 * its latest version. The lock is named by a 64-bit hash of site and key: two
 * documents sharing a hash would only wait for each other, never mix.
 */
async function lockAndReadLatest(client: pg.PoolClient, site: string, documentKey: string): Promise<LatestVersion | null> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${site}\n${documentKey}`]);
  const { rows } = await client.query<LatestVersion>(
    `SELECT version, url, title, content_hash, removed, course_code
       FROM versions
      WHERE site = $1 AND document_key = $2
      ORDER BY version DESC
      LIMIT 1`,
    [site, documentKey],
  );
  return rows[0] ?? null;
}

/** One multi-row INSERT per ROWS_PER_INSERT rows: a page of 150 blocks is one statement, not 150. */
async function insertRows(client: pg.PoolClient, table: "blocks" | "links", columns: string[], rows: unknown[][]): Promise<void> {
  for (let start = 0; start < rows.length; start += ROWS_PER_INSERT) {
    const chunk = rows.slice(start, start + ROWS_PER_INSERT);
    const values = chunk.map((_, r) => `(${columns.map((__, c) => `$${r * columns.length + c + 1}`).join(", ")})`).join(", ");
    await client.query(`INSERT INTO ${table} (${columns.join(", ")}) VALUES ${values}`, chunk.flat());
  }
}

/** --dry-run: documents are logged, not saved. */
export class DryRunDocumentStore implements DocumentStore {
  async saveVersion(doc: CleanDocument): Promise<SaveOutcome> {
    log.info("dry run: document not saved", { site: doc.site, key: doc.documentKey, blocks: doc.blocks.length, links: doc.links.length });
    return { outcome: "dry-run" };
  }

  async markRemoved(site: string, url: string): Promise<RemovalOutcome> {
    log.info("dry run: removal not saved", { site, url });
    return { outcome: "dry-run" };
  }

  async saveRejection(rejection: Rejection): Promise<void> {
    log.info("dry run: rejection not saved", { site: rejection.site, url: rejection.url });
  }
}
