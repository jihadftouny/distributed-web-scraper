import { parseArgs } from "node:util";

import { buildDocuments } from "../crawler/documents.js";
import { validateDocument } from "../crawler/documentSchema.js";
import { PgDocumentStore } from "../crawler/documentStore.js";
import { parsePage } from "../crawler/parse.js";
import { getSite } from "../crawler/sites/index.js";
import { loadConfig } from "../shared/config.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * One document per course, from the pages already stored (ADR-021): no
 * re-crawl. Reads every stored page of the site from pages_raw, cuts it into
 * its course documents with the site's own rules (the same buildDocuments()
 * a crawl uses), validates each one and saves it as a version. Safe to run
 * twice: a course whose content hasn't changed is "unchanged" and writes nothing.
 *
 *   npm run split-courses -- --site yale [--dry-run] [--limit N]
 *
 * Only course documents are saved: the pages without courses keep their
 * Phase 1 documents as they are.
 */

const log = createLogger("split-courses");
const USAGE = "Usage: npm run split-courses -- --site yale [--dry-run] [--limit N]";

export interface SplitSummary {
  site: string;
  pages: number;
  pagesWithCourses: number;
  courses: number;
  crossListed: number;
  newVersions: number;
  unchanged: number;
  rejected: number;
  durationMs: number;
}

interface RawRow {
  url: string;
  final_url: string;
  html: string;
  fetched_at: Date;
}

/** Splits every stored page of one site into course documents and saves them (logged step by step). */
export async function splitCourses(pool: Pool, siteId: string, options: { dryRun?: boolean; limit?: number } = {}): Promise<SplitSummary> {
  const site = getSite(siteId);
  if (!site) throw new Error(`unknown site "${siteId}"`);
  if (!site.courses) throw new Error(`site "${siteId}" has no course documents (no "courses" rules in its config)`);
  const startedAt = Date.now();
  const store = new PgDocumentStore(pool);
  const { rows } = await pool.query<RawRow>(
    `SELECT url, final_url, html, fetched_at FROM pages_raw WHERE site = $1 AND status_code = 200 ORDER BY url ${options.limit ? "LIMIT " + Number(options.limit) : ""}`,
    [siteId],
  );
  log.info("stored pages read", { site: siteId, pages: rows.length, ms: Date.now() - startedAt });
  const summary: SplitSummary = { site: siteId, pages: rows.length, pagesWithCourses: 0, courses: 0, crossListed: 0, newVersions: 0, unchanged: 0, rejected: 0, durationMs: 0 };
  for (const row of rows) {
    const parsed = parsePage(row.html, row.final_url, site);
    const docs = buildDocuments({ html: row.html, url: row.url, finalUrl: row.final_url, crawledAt: row.fetched_at, parsed }, site).filter((doc) => doc.courseCode !== null);
    if (docs.length === 0) continue;
    summary.pagesWithCourses++;
    let pageNew = 0;
    for (const doc of docs) {
      summary.courses++;
      if (doc.blocks[0]?.text.includes(" / ")) summary.crossListed++;
      const check = validateDocument(doc, site);
      if (!check.ok) {
        summary.rejected++;
        log.warn("course document rejected (not saved)", { url: row.url, key: doc.documentKey, reason: check.reason });
        if (!options.dryRun) await store.saveRejection({ site: siteId, url: row.url, documentKey: doc.documentKey, reason: check.reason, contentHash: doc.contentHash, rejectedAt: doc.crawledAt });
        continue;
      }
      if (options.dryRun) continue;
      const saved = await store.saveVersion(doc);
      if (saved.outcome === "new-version") {
        summary.newVersions++;
        pageNew++;
      } else if (saved.outcome === "unchanged") summary.unchanged++;
    }
    log.info("page split", { url: row.url, courses: docs.length, newVersions: pageNew });
  }
  summary.durationMs = Date.now() - startedAt;
  log.info("split finished", { ...summary, dryRun: options.dryRun ?? false });
  return summary;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { site: { type: "string" }, "dry-run": { type: "boolean", default: false }, limit: { type: "string" } } });
  if (!values.site) throw new Error(`--site is required.\n${USAGE}`);
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);
  log.info("split command", { site: values.site, dryRun: values["dry-run"], limit: values.limit });
  const pool = createPool(config.DATABASE_URL);
  try {
    await runMigrations(pool);
    await splitCourses(pool, values.site, { dryRun: values["dry-run"], limit: values.limit ? Number(values.limit) : undefined });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && /split-courses\.[tj]s$/.test(process.argv[1])) {
  main().catch((error: unknown) => {
    log.error("split failed", { error, stack: error instanceof Error ? error.stack : undefined });
    process.exitCode = 1;
  });
}
