import { randomUUID } from "node:crypto";

import { afterAll, describe, expect, it } from "vitest";

import { deleteSiteRows } from "../../test/support/cleanup.js";
import { DATABASE_URL, postgresAvailable } from "../../test/support/services.js";
import { createPool, runMigrations } from "../shared/db.js";
import type { Block } from "./clean.js";
import { contentHash, type CleanDocument } from "./documents.js";
import { PgDocumentStore } from "./documentStore.js";
import { PgPageStore } from "./store.js";
import type { FetchResult } from "./types.js";

/**
 * The document store against a real Postgres (the test database, or the CI
 * service). Every test writes under a site name of its own, so tests never
 * share rows; afterAll deletes every site they made.
 */
const available = await postgresAvailable();
const pool = available ? createPool(DATABASE_URL) : undefined;
if (pool) await runMigrations(pool);
const store = pool ? new PgDocumentStore(pool) : undefined;
const sites: string[] = [];

afterAll(async () => {
  if (pool) for (const site of sites) await deleteSiteRows(pool, site);
  await pool?.end();
});

function newSite(): string {
  const site = `test-${randomUUID().slice(0, 8)}`;
  sites.push(site);
  return site;
}

function doc(site: string, url: string, blocks: Block[], extra: Partial<CleanDocument> = {}): CleanDocument {
  const title = extra.title ?? "A page";
  return {
    site,
    documentKey: url,
    url,
    title,
    blocks,
    links: [],
    courseCode: null,
    contentHash: contentHash(title, blocks),
    crawledAt: new Date(),
    ...extra,
  };
}

async function versionsOf(site: string, key: string): Promise<Array<{ id: string; version: number; removed: boolean; content_hash: string | null; title: string }>> {
  const { rows } = await pool!.query("SELECT id, version, removed, content_hash, title FROM versions WHERE site = $1 AND document_key = $2 ORDER BY version", [site, key]);
  return rows;
}

describe.skipIf(!available)("PgDocumentStore (real Postgres)", () => {
  it("saves the first version with its blocks in order, a table as rows and columns, and its links", async () => {
    const site = newSite();
    const table: Block = { type: "table", text: "Course | Credits\nCMPS 201 | 3", header: ["Course", "Credits"], rows: [["CMPS 201", "3"], ["CMPS 202", ""]] };
    const blocks: Block[] = [{ type: "heading", level: 1, text: "Plan" }, { type: "paragraph", text: "Intro" }, table, { type: "list", text: "a\nb" }];
    const d = doc(site, "https://t.test/plan", blocks, { links: [{ targetUrl: "https://t.test/a", text: "A" }, { targetUrl: "https://elsewhere.test/", text: "" }] });

    expect(await store!.saveVersion(d)).toEqual({ outcome: "new-version", version: 1 });

    const [v1] = await versionsOf(site, d.documentKey);
    const { rows: stored } = await pool!.query("SELECT position, type, heading_level, text, table_header, table_rows FROM blocks WHERE version_id = $1 ORDER BY position", [v1!.id]);
    expect(stored).toEqual([
      { position: 0, type: "heading", heading_level: 1, text: "Plan", table_header: null, table_rows: null },
      { position: 1, type: "paragraph", heading_level: null, text: "Intro", table_header: null, table_rows: null },
      { position: 2, type: "table", heading_level: null, text: table.text, table_header: ["Course", "Credits"], table_rows: [["CMPS 201", "3"], ["CMPS 202", ""]] },
      { position: 3, type: "list", heading_level: null, text: "a\nb", table_header: null, table_rows: null },
    ]);
    const { rows: links } = await pool!.query("SELECT position, target_url, link_text FROM links WHERE version_id = $1 ORDER BY position", [v1!.id]);
    expect(links).toEqual([
      { position: 0, target_url: "https://t.test/a", link_text: "A" },
      { position: 1, target_url: "https://elsewhere.test/", link_text: "" },
    ]);
  });

  it("the same content again (a job that runs twice, or an unchanged page) writes nothing", async () => {
    const site = newSite();
    const d = doc(site, "https://t.test/same", [{ type: "paragraph", text: "Same" }]);
    expect(await store!.saveVersion(d)).toEqual({ outcome: "new-version", version: 1 });
    expect(await store!.saveVersion({ ...d, crawledAt: new Date() })).toEqual({ outcome: "unchanged", version: 1 });
    expect(await versionsOf(site, d.documentKey)).toHaveLength(1);
  });

  it("changed content is version 2; version 1 and its blocks stay as they were", async () => {
    const site = newSite();
    const v1 = doc(site, "https://t.test/changes", [{ type: "paragraph", text: "Before" }]);
    const v2 = doc(site, "https://t.test/changes", [{ type: "paragraph", text: "After" }]);
    await store!.saveVersion(v1);
    expect(await store!.saveVersion(v2)).toEqual({ outcome: "new-version", version: 2 });

    const rows = await versionsOf(site, v1.documentKey);
    expect(rows.map((row) => [row.version, row.content_hash])).toEqual([
      [1, v1.contentHash],
      [2, v2.contentHash],
    ]);
    const { rows: oldBlocks } = await pool!.query("SELECT text FROM blocks WHERE version_id = $1", [rows[0]!.id]);
    expect(oldBlocks).toEqual([{ text: "Before" }]);
  });

  it("five workers saving the same new content at once make exactly one version (the per-document lock)", async () => {
    const site = newSite();
    const d = doc(site, "https://t.test/race", [{ type: "paragraph", text: "Raced" }]);
    const outcomes = await Promise.all(Array.from({ length: 5 }, () => store!.saveVersion({ ...d })));
    expect(outcomes.filter((o) => o.outcome === "new-version")).toHaveLength(1);
    expect(outcomes.filter((o) => o.outcome === "unchanged")).toHaveLength(4);
    expect(await versionsOf(site, d.documentKey)).toHaveLength(1);
  });

  it("404 or 410: a new version marked removed, once; the old ones stay; content that comes back is a new version", async () => {
    const site = newSite();
    const url = "https://t.test/gone";
    const d = doc(site, url, [{ type: "paragraph", text: "Here" }], { title: "Gone soon" });
    await store!.saveVersion(d);

    expect(await store!.markRemoved(site, url, new Date())).toEqual({ outcome: "marked-removed", version: 2 });
    expect(await store!.markRemoved(site, url, new Date())).toEqual({ outcome: "already-removed", version: 2 });
    const rows = await versionsOf(site, url);
    expect(rows.map((row) => [row.version, row.removed, row.content_hash, row.title])).toEqual([
      [1, false, d.contentHash, "Gone soon"],
      [2, true, null, "Gone soon"],
    ]);
    const { rows: markerBlocks } = await pool!.query("SELECT count(*)::int AS n FROM blocks WHERE version_id = $1", [rows[1]!.id]);
    expect(markerBlocks[0].n).toBe(0);

    // The page comes back with the very same content: still a new version, since the latest one says "removed".
    expect(await store!.saveVersion({ ...d, crawledAt: new Date() })).toEqual({ outcome: "new-version", version: 3 });
  });

  it("a 404 for a URL that never had a document marks nothing", async () => {
    const site = newSite();
    expect(await store!.markRemoved(site, "https://t.test/never", new Date())).toEqual({ outcome: "never-saved" });
    expect(await versionsOf(site, "https://t.test/never")).toHaveLength(0);
  });

  it("a Stanford course is keyed by its code: the same course read from two results pages is one document", async () => {
    const site = newSite();
    const blocks: Block[] = [{ type: "heading", level: 2, text: "CS 24: Minds and Machines" }];
    const course = (url: string): CleanDocument => doc(site, url, blocks, { documentKey: "CS 24", courseCode: "CS 24", title: "Minds and Machines" });
    expect(await store!.saveVersion(course("https://t.test/search?page=0"))).toEqual({ outcome: "new-version", version: 1 });
    expect(await store!.saveVersion(course("https://t.test/search?page=1"))).toEqual({ outcome: "unchanged", version: 1 });
    // A 404 on a results page says nothing about its courses: nothing is keyed by that URL.
    expect(await store!.markRemoved(site, "https://t.test/search?page=0", new Date())).toEqual({ outcome: "never-saved" });
  });

  it("which pages link to this one: one query on links.target_url", async () => {
    const site = newSite();
    const target = `https://t.test/${site}/target`;
    await store!.saveVersion(doc(site, "https://t.test/a", [{ type: "paragraph", text: "A" }], { links: [{ targetUrl: target, text: "to target" }] }));
    await store!.saveVersion(doc(site, "https://t.test/b", [{ type: "paragraph", text: "B" }], { links: [{ targetUrl: target, text: "also" }] }));
    await store!.saveVersion(doc(site, "https://t.test/c", [{ type: "paragraph", text: "C" }]));
    const { rows } = await pool!.query(
      "SELECT v.url, l.link_text FROM links l JOIN versions v ON v.id = l.version_id WHERE l.target_url = $1 ORDER BY v.url",
      [target],
    );
    expect(rows).toEqual([
      { url: "https://t.test/a", link_text: "to target" },
      { url: "https://t.test/b", link_text: "also" },
    ]);
  });

  it("a new version carries its search words (ADR-012): the title weighted A, the blocks B; a removed marker none", async () => {
    const site = newSite();
    const url = "https://t.test/search-words";
    const blocks: Block[] = [{ type: "heading", level: 1, text: "Neural networks" }, { type: "paragraph", text: "Students train classifiers." }];
    await store!.saveVersion(doc(site, url, blocks, { title: "Deep Learning" }));
    await store!.markRemoved(site, url, new Date());

    // "stored" is what the save path wrote; "rebuilt" is migration 006's formula
    // over the stored title and blocks. They must agree, or versions saved
    // before the migration would be searched by different words than new ones.
    const { rows } = await pool!.query(
      `SELECT v.version, v.search_vector::text AS stored,
              (setweight(to_tsvector('english', v.title), 'A')
               || setweight(to_tsvector('english', coalesce(
                    (SELECT string_agg(b.text, E'\\n' ORDER BY b.position) FROM blocks b WHERE b.version_id = v.id), '')), 'B'))::text AS rebuilt
         FROM versions v WHERE v.site = $1 ORDER BY v.version`,
      [site],
    );
    expect(rows[0].stored).toBe(rows[0].rebuilt);
    // English rules: words are stemmed ("Learning" is stored as "learn"); the title's words carry weight A, the body's B.
    expect(rows[0].stored).toMatch(/'deep':1A/);
    expect(rows[0].stored).toMatch(/'learn':2A/);
    expect(rows[0].stored).toMatch(/'train':\d+B/);
    // The removed marker (version 2) has no content, so nothing to search.
    expect(rows[1]).toMatchObject({ version: 2, stored: null });
  });

  it("the same rejection saved twice is one row, with the later time", async () => {
    const site = newSite();
    const rejection = { site, url: "https://t.test/bad", documentKey: "https://t.test/bad", reason: "title: is empty", contentHash: "b".repeat(64), rejectedAt: new Date("2026-12-01T10:00:00Z") };
    await store!.saveRejection(rejection);
    await store!.saveRejection({ ...rejection, rejectedAt: new Date("2026-12-01T11:00:00Z") });
    const { rows } = await pool!.query("SELECT reason, rejected_at FROM rejections WHERE site = $1", [site]);
    expect(rows).toEqual([{ reason: "title: is empty", rejected_at: new Date("2026-12-01T11:00:00Z") }]);
  });

  it("every foreign key has an index that starts with it (Postgres doesn't add one)", async () => {
    const { rows: keys } = await pool!.query(
      `SELECT c.conrelid::regclass::text AS table_name, a.attname AS column_name,
              EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1]) AS indexed
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.contype = 'f' AND c.conrelid::regclass::text IN ('blocks', 'links')
        ORDER BY 1`,
    );
    expect(keys).toEqual([
      { table_name: "blocks", column_name: "version_id", indexed: true },
      { table_name: "links", column_name: "version_id", indexed: true },
    ]);
  });
});

describe.skipIf(!available)("PgPageStore: what a re-crawl sends back (real Postgres)", () => {
  const pages = pool ? new PgPageStore(pool) : undefined;
  const page = (url: string, overrides: Partial<FetchResult> = {}): FetchResult => ({
    requestedUrl: url,
    finalUrl: url,
    status: 200,
    contentType: "text/html",
    etag: '"v1"',
    lastModified: "Tue, 01 Dec 2026 10:00:00 GMT",
    retryAfter: null,
    body: "<p>saved</p>",
    fetchedAt: new Date("2026-12-01T10:00:00Z"),
    durationMs: 12,
    mode: "static",
    redirects: 0,
    ...overrides,
  });

  it("the saved copy's ETag and Last-Modified, and the copy itself", async () => {
    const url = `https://t.test/${randomUUID()}`;
    await pages!.savePage(newSite(), page(url));
    expect(await pages!.savedValidators(url)).toEqual({ etag: '"v1"', lastModified: "Tue, 01 Dec 2026 10:00:00 GMT" });
    expect(await pages!.loadPage(url)).toMatchObject({ requestedUrl: url, status: 200, body: "<p>saved</p>", etag: '"v1"' });
  });

  it("no validators for a page never saved, saved without them, or saved as an error page", async () => {
    const url = `https://t.test/${randomUUID()}`;
    const site = newSite();
    expect(await pages!.savedValidators(url)).toBeNull();
    await pages!.savePage(site, page(url, { etag: null, lastModified: null }));
    expect(await pages!.savedValidators(url)).toBeNull();
    await pages!.savePage(site, page(url, { status: 404 }));
    expect(await pages!.savedValidators(url)).toBeNull();
  });
});
