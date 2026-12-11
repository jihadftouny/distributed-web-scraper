import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";

import type { Pool } from "pg";

import {
  instructorNamesIn,
  isPersonLink,
  nameMatcher,
  peopleLeftIn,
  redactBlockText,
  redactRawHtml,
  removeNamesFromProse,
  SITES_WITHOUT_INSTRUCTOR_NAMES,
  type NameMatcher,
} from "../export/redact.js";
import type { ExportDocument } from "../export/export.js";
import { createPool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";

/**
 * The database dump (Phase 2 deliverable), without people (Jihad, Dec 11,
 * 2026: option C). The live database keeps Stanford's pages as crawled; the
 * dump must not, because Stanford's terms restrict republishing and its
 * instructors' names were taken out of the repository's history on Dec 4.
 *
 *   1. copy the database to a throwaway one (CREATE DATABASE ... TEMPLATE);
 *   2. in the copy, take the listed instructors' names and emails out of
 *      Stanford's raw pages, blocks (text and table cells) and links, and
 *      rebuild those versions' search words;
 *   3. scan every text column of every table in the copy for a name, an
 *      instructor page id, or (on Stanford's own rows) an email: any hit
 *      stops the dump before a file is written;
 *   4. pg_dump the copy (custom format, compressed) and drop the copy.
 *
 * The live database is only read. Chunks and the graph were built from text
 * already without names (ADR-025), so step 2 doesn't touch them; step 3
 * checks them all the same.
 */

const log = createLogger("dump");

export interface DumpOptions {
  /** The live database's URL (DATABASE_URL). */
  databaseUrl: string;
  /** Where the dump file goes. */
  outFile: string;
  /** Runs pg_dump against the copy and writes to the file (injectable for tests). */
  pgDump?: (database: string, outFile: string) => Promise<void>;
}

export interface DumpResult {
  names: number;
  blocksChanged: number;
  blocksDropped: number;
  cellsChanged: number;
  linksDropped: number;
  pagesChanged: number;
  namesReplaced: number;
  emailsRemoved: number;
  columnsScanned: number;
  bytes: number;
}

const COPY_NAME = "scraper_dump_copy";

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

async function timed<T>(step: string, fn: () => Promise<T>): Promise<T> {
  const started = Date.now();
  log.info(`${step}: start`);
  const result = await fn();
  log.info(`${step}: done`, { ms: Date.now() - started });
  return result;
}

/** The pg_dump in the Compose db container (the repo's one-command setup). */
export function dockerPgDump(database: string, outFile: string): Promise<void> {
  return new Promise((resolve, reject) => {
    mkdirSync(dirname(outFile), { recursive: true });
    const args = ["compose", "exec", "-T", "db", "pg_dump", "-U", "postgres", "-d", database, "-Fc", "-Z", "9", "--no-owner"];
    log.info("external command", { command: `docker ${args.join(" ")}`, outFile });
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    const out = createWriteStream(outFile);
    child.stdout.pipe(out);
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      log.info("external command finished", { exitCode: code, stderr: stderr.trim().slice(0, 2000) });
      out.close();
      if (code === 0) resolve();
      else reject(new Error(`pg_dump exited with ${code}: ${stderr.trim()}`));
    });
  });
}

/** Every listed instructor of the sites without names, over all their versions. */
async function siteMatcher(pool: Pool): Promise<{ matcher: NameMatcher | null; names: number }> {
  const sites = [...SITES_WITHOUT_INSTRUCTOR_NAMES];
  const { rows: versions } = await pool.query<{ id: string }>("SELECT id FROM versions WHERE site = ANY($1) AND NOT removed", [sites]);
  const ids = versions.map((v) => v.id);
  const [blocks, links] = await Promise.all([
    pool.query<{ version_id: string; type: string; text: string }>("SELECT version_id, type, text FROM blocks WHERE version_id = ANY($1::bigint[])", [ids]),
    pool.query<{ version_id: string; target_url: string; link_text: string }>("SELECT version_id, target_url, link_text FROM links WHERE version_id = ANY($1::bigint[])", [ids]),
  ]);
  // One pseudo-document is enough: instructorNamesIn only reads blocks' texts and links.
  const doc = {
    blocks: blocks.rows.map((b) => ({ type: b.type, text: b.text })),
    links: links.rows.map((l) => ({ targetUrl: l.target_url, text: l.link_text })),
  } as unknown as ExportDocument;
  const names = instructorNamesIn([doc]);
  log.info("instructor names read", { sites, versions: ids.length, names: names.length });
  return { matcher: nameMatcher(names), names: names.length };
}

async function redactCopy(pool: Pool, matcher: NameMatcher | null): Promise<Omit<DumpResult, "names" | "columnsScanned" | "bytes">> {
  const sites = [...SITES_WITHOUT_INSTRUCTOR_NAMES];
  const r = { blocksChanged: 0, blocksDropped: 0, cellsChanged: 0, linksDropped: 0, pagesChanged: 0, namesReplaced: 0, emailsRemoved: 0 };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: blocks } = await client.query<{ id: string; type: string; text: string; table_header: string[] | null; table_rows: string[][] | null }>(
      "SELECT b.id, b.type, b.text, b.table_header, b.table_rows FROM blocks b JOIN versions v ON v.id = b.version_id WHERE v.site = ANY($1)",
      [sites],
    );
    for (const b of blocks) {
      const result = redactBlockText(b.type, b.text, matcher);
      if (result === null) {
        await client.query("DELETE FROM blocks WHERE id = $1", [b.id]);
        r.blocksDropped++;
        continue;
      }
      r.namesReplaced += result.names;
      r.emailsRemoved += result.emails;
      const cell = (text: string): string => {
        const out = removeNamesFromProse(text, matcher);
        r.namesReplaced += out.names;
        r.emailsRemoved += out.emails;
        if (out.text !== text) r.cellsChanged++;
        return out.text;
      };
      const header = b.table_header?.map(cell) ?? null;
      const rowsOut = b.table_rows?.map((row) => row.map(cell)) ?? null;
      const changed = result.text !== b.text || JSON.stringify(header) !== JSON.stringify(b.table_header) || JSON.stringify(rowsOut) !== JSON.stringify(b.table_rows);
      if (changed) {
        await client.query("UPDATE blocks SET text = $2, table_header = $3, table_rows = $4 WHERE id = $1", [b.id, result.text, header, rowsOut]);
        r.blocksChanged++;
      }
    }
    log.info("blocks redacted", { blocks: blocks.length, changed: r.blocksChanged, dropped: r.blocksDropped, cellsChanged: r.cellsChanged });

    const { rows: links } = await client.query<{ id: string; target_url: string; link_text: string }>(
      "SELECT l.id, l.target_url, l.link_text FROM links l JOIN versions v ON v.id = l.version_id WHERE v.site = ANY($1)",
      [sites],
    );
    for (const l of links) {
      if (isPersonLink(l.target_url, l.link_text)) {
        await client.query("DELETE FROM links WHERE id = $1", [l.id]);
        r.linksDropped++;
      }
    }
    log.info("links redacted", { links: links.length, dropped: r.linksDropped });

    const { rows: pages } = await client.query<{ id: string; html: string }>("SELECT id, html FROM pages_raw WHERE site = ANY($1)", [sites]);
    for (const p of pages) {
      const out = redactRawHtml(p.html, matcher);
      r.namesReplaced += out.names;
      r.emailsRemoved += out.emails;
      if (out.html !== p.html) {
        await client.query("UPDATE pages_raw SET html = $2, bytes = octet_length($2) WHERE id = $1", [p.id, out.html]);
        r.pagesChanged++;
      }
    }
    log.info("raw pages redacted", { pages: pages.length, changed: r.pagesChanged });

    // The versions' search words were built from the blocks as crawled: rebuild them from the redacted ones.
    const { rowCount } = await client.query(
      `UPDATE versions v
          SET search_vector = setweight(to_tsvector('english', v.title), 'A')
                           || setweight(to_tsvector('english', coalesce(
                                (SELECT string_agg(b.text, E'\\n' ORDER BY b.position) FROM blocks b WHERE b.version_id = v.id), '')), 'B')
        WHERE v.site = ANY($1) AND NOT v.removed`,
      [sites],
    );
    log.info("search words rebuilt", { versions: rowCount });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return r;
}

/**
 * Every text, text[] and jsonb column of every table, outside Postgres' own
 * schemas, checked for people. On the rows of a site without names (tables
 * with a `site` column, or a `version_id` of such a site's version) the
 * listed names, instructor page ids and emails all count. Elsewhere only
 * instructor page ids count: other sites publish their own people (Yale's
 * instructors are in the ontology by design, ADR-025), and a Stanford
 * surname with a matching initial there is someone else ("Zhang, X.").
 */
export async function scanForPeople(pool: Pool, matcher: NameMatcher | null): Promise<{ columns: number; hits: { table: string; column: string; found: string }[] }> {
  const sites = [...SITES_WITHOUT_INSTRUCTOR_NAMES];
  const { rows: cols } = await pool.query<{ table_schema: string; table_name: string; column_name: string; data_type: string; has_site: boolean; has_version: boolean }>(
    `SELECT c.table_schema, c.table_name, c.column_name, c.data_type,
            EXISTS (SELECT 1 FROM information_schema.columns s WHERE s.table_schema = c.table_schema AND s.table_name = c.table_name AND s.column_name = 'site') AS has_site,
            EXISTS (SELECT 1 FROM information_schema.columns s WHERE s.table_schema = c.table_schema AND s.table_name = c.table_name AND s.column_name = 'version_id') AS has_version
       FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema')
        AND c.data_type IN ('text', 'ARRAY', 'jsonb', 'character varying')
      ORDER BY 1, 2, 3`,
  );
  const hits: { table: string; column: string; found: string }[] = [];
  for (const c of cols) {
    const table = `"${c.table_schema}"."${c.table_name}"`;
    const scoped = c.has_site ? "site = ANY($1)" : c.has_version ? `version_id IN (SELECT id FROM public.versions WHERE site = ANY($1))` : "false";
    const started = Date.now();
    const { rows } = await pool.query<{ value: string; strict: boolean }>(
      `SELECT "${c.column_name}"::text AS value, ${scoped} AS strict FROM ${table} WHERE "${c.column_name}" IS NOT NULL`,
      scoped === "false" ? [] : [sites],
    );
    let found = 0;
    for (const row of rows) {
      const left = row.strict ? peopleLeftIn(row.value, matcher, true) : peopleLeftIn(row.value, null, false);
      for (const hit of left) {
        found++;
        if (hits.length < 50) hits.push({ table, column: c.column_name, found: hit });
      }
    }
    log.debug("column scanned", { table, column: c.column_name, rows: rows.length, strictRows: rows.filter((r) => r.strict).length, found, ms: Date.now() - started });
  }
  return { columns: cols.length, hits };
}

export async function makeDump(options: DumpOptions): Promise<DumpResult> {
  const live = new URL(options.databaseUrl).pathname.slice(1);
  const admin = createPool(withDatabase(options.databaseUrl, "postgres"));
  try {
    await timed("copy the database", async () => {
      await admin.query(`DROP DATABASE IF EXISTS ${COPY_NAME}`);
      await admin.query(`CREATE DATABASE ${COPY_NAME} TEMPLATE "${live}"`);
    });
    const copy = createPool(withDatabase(options.databaseUrl, COPY_NAME));
    let result: DumpResult;
    try {
      const { matcher, names } = await timed("read the instructor names", () => siteMatcher(copy));
      if (matcher === null) throw new Error("No instructor names found for the sites without names: refusing to dump (the name list is what the check relies on).");
      const redaction = await timed("take people out of the copy", () => redactCopy(copy, matcher));
      const scan = await timed("scan every table for people", () => scanForPeople(copy, matcher));
      if (scan.hits.length > 0) {
        for (const h of scan.hits) log.error("person left in the copy", h);
        throw new Error(`${scan.hits.length}+ people left in the copy (first: ${scan.hits[0]!.table}.${scan.hits[0]!.column}): no dump written.`);
      }
      await copy.end();
      await timed("pg_dump the copy", () => (options.pgDump ?? dockerPgDump)(COPY_NAME, options.outFile));
      const bytes = statSync(options.outFile).size;
      result = { names, ...redaction, columnsScanned: scan.columns, bytes };
    } finally {
      await copy.end().catch(() => undefined);
    }
    return result;
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${COPY_NAME}`).catch((error: unknown) => log.error("copy not dropped", { error }));
    await admin.end();
  }
}
