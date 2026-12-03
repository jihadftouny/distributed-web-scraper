import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";

import { deleteKeysUnder, deleteRowsUnder } from "../../test/support/cleanup.js";
import { DATABASE_URL, postgresAvailable, REDIS_URL, redisAvailable } from "../../test/support/services.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { startTestServer, type TestServer } from "../testserver/server.js";
import { DEFAULT_RETRY_POLICY } from "./backoff.js";
import { crawlOne, newCrawlStats, type CrawlContext } from "./crawler.js";
import { PgDocumentStore } from "./documentStore.js";
import { BrowserRenderer, fetchStatic, httpGetText } from "./fetcher.js";
import { MemoryFrontier } from "./frontier.js";
import { RedisTokenBucket } from "./ratelimit.js";
import { RobotsCache } from "./robots.js";
import { testSite } from "./sites/testsite.js";
import { PgPageStore } from "./store.js";
import type { CrawlMode } from "./types.js";

/**
 * Versioning end to end (ADR-008): crawlOne() against the local test site,
 * with the real rate limit (Redis) and the real stores (Postgres), exactly as
 * a worker runs it. The test site edits and removes pages between crawls;
 * its request log says what it answered (200, 304, 404).
 *
 * Every test uses page ids of its own, so runs never share documents.
 */
const available = (await redisAvailable()) && (await postgresAvailable());
const USER_AGENT = "versioning-test";

let server: TestServer;
let pool: Pool;
let redis: Redis;
/** This file's rate-limit buckets: each context gets its own under this prefix, so tests never wait on each other. */
const BUCKETS = `test:versioning:${randomUUID().slice(0, 8)}:`;
const renderer = new BrowserRenderer(USER_AGENT); // never started: the test site is static

beforeAll(async () => {
  if (!available) return;
  server = await startTestServer({ pages: 20 });
  pool = createPool(DATABASE_URL);
  await runMigrations(pool);
  redis = new Redis(REDIS_URL);
});

afterAll(async () => {
  // Everything this file saved is under the test server's address; its buckets under BUCKETS.
  if (pool && server) await deleteRowsUnder(pool, `${server.url}/`);
  if (redis) await deleteKeysUnder(redis, BUCKETS);
  await server?.close();
  await pool?.end();
  redis?.disconnect();
});

function context(mode: CrawlMode = "incremental"): CrawlContext {
  return {
    site: testSite(server.url, 1),
    mode,
    userAgent: USER_AGENT,
    frontier: new MemoryFrontier({ maxPages: 100, maxDepth: 0 }),
    robots: new RobotsCache({ userAgent: USER_AGENT, timeoutMs: 5_000, httpGet: httpGetText }),
    limiter: new RedisTokenBucket(redis, { keyPrefix: `${BUCKETS}${randomUUID()}:` }),
    retryPolicy: DEFAULT_RETRY_POLICY,
    renderer,
    store: new PgPageStore(pool),
    documents: new PgDocumentStore(pool),
    stats: newCrawlStats(),
  };
}

async function crawl(urls: string[], mode: CrawlMode = "incremental"): Promise<CrawlContext["stats"]> {
  const ctx = context(mode);
  for (const url of urls) await crawlOne({ url, depth: 0 }, ctx);
  return ctx.stats;
}

async function versions(url: string): Promise<Array<{ version: number; removed: boolean; content_hash: string | null }>> {
  const { rows } = await pool.query("SELECT version, removed, content_hash FROM versions WHERE site = 'testsite' AND document_key = $1 ORDER BY version", [url]);
  return rows;
}

/** What the test site answered to each request for this path, in order. */
function answers(path: string): Array<number | null> {
  return server
    .requests()
    .filter((r) => r.path === path)
    .map((r) => r.status);
}

/** Deletes everything saved for one URL (its versions, their blocks and links, the raw page). */
async function forget(url: string): Promise<void> {
  await pool.query("DELETE FROM links WHERE version_id IN (SELECT id FROM versions WHERE site = 'testsite' AND document_key = $1)", [url]);
  await pool.query("DELETE FROM blocks WHERE version_id IN (SELECT id FROM versions WHERE site = 'testsite' AND document_key = $1)", [url]);
  await pool.query("DELETE FROM versions WHERE site = 'testsite' AND document_key = $1", [url]);
  await pool.query("DELETE FROM pages_raw WHERE url = $1", [url]);
}

async function control(route: string, params: Record<string, string>): Promise<void> {
  await fetch(`${server.url}${route}?${new URLSearchParams(params)}`);
}

describe.skipIf(!available)("versioning end to end (crawlOne, test site, Postgres)", () => {
  it("crawl, change one page, re-crawl: v2 for the changed page, 304 and no new version for the unchanged one, removed for the 404", async () => {
    const id = randomUUID().slice(0, 8);
    const changed = `/scenario/doc/${id}-changed`;
    const same = `/scenario/doc/${id}-same`;
    const gone = `/scenario/doc/${id}-gone`;
    const noisy = `/scenario/served-time/${id}-noisy`;
    const urls = [changed, same, gone, noisy].map((path) => `${server.url}${path}`);

    const first = await crawl(urls);
    expect(first).toMatchObject({ newVersions: 4, unchanged: 0, notModified: 0, removed: 0 });

    await control("/__edit", { path: changed, text: "The second version: one sentence changed." });
    await control("/__remove", { path: gone, status: "404" });
    const second = await crawl(urls);

    // Changed: the edit changed the ETag, so the page came back (200) and its new hash made version 2.
    expect(answers(changed)).toEqual([200, 200]);
    expect((await versions(urls[0]!)).map((v) => v.version)).toEqual([1, 2]);
    // Unchanged: the site said 304, nothing was downloaded, no new version.
    expect(answers(same)).toEqual([200, 304]);
    expect((await versions(urls[1]!)).map((v) => v.version)).toEqual([1]);
    // Gone: 404, so a new version marked removed; version 1 is still there.
    expect(answers(gone)).toEqual([200, 404]);
    expect((await versions(urls[2]!)).map((v) => [v.version, v.removed])).toEqual([
      [1, false],
      [2, true],
    ]);
    // No ETag and a new served time in the raw HTML: downloaded again (200), same cleaned content, no new version.
    expect(answers(noisy)).toEqual([200, 200]);
    expect((await versions(urls[3]!)).map((v) => v.version)).toEqual([1]);

    expect(second).toMatchObject({ newVersions: 1, unchanged: 2, notModified: 1, removed: 1 });
  });

  it("a full crawl (ADR-018) downloads an unchanged page again, 200 not 304, and adds no version", async () => {
    const path = `/scenario/doc/${randomUUID().slice(0, 8)}-full`;
    const url = `${server.url}${path}`;
    await crawl([url]); // the first visit: 200, version 1
    const incremental = await crawl([url]); // the saved ETag goes back: 304, nothing downloaded
    const full = await crawl([url], "full"); // no ETag sent: the whole page again

    expect(answers(path)).toEqual([200, 304, 200]);
    expect(incremental).toMatchObject({ notModified: 1, saved: 0, newVersions: 0, unchanged: 1 });
    // Downloaded and saved again, but its cleaned content has the same hash: no new version (ADR-008).
    expect(full).toMatchObject({ notModified: 0, saved: 1, newVersions: 0, unchanged: 1 });
    expect((await versions(url)).map((v) => v.version)).toEqual([1]);
  });

  it("a copy of a real AUB page: a deadline changed, then a paragraph added, makes versions 2 and 3, each with its table and links", async () => {
    const path = `/copies/aub-admissions/${randomUUID().slice(0, 8)}`;
    const url = `${server.url}${path}`;
    // Deleted afterwards: a leftover three-version copy would compete with the
    // real one (npm run prove:aub-copy) for the export's several-versions.json.
    onTestFinished(() => forget(url));
    await crawl([url]);
    await control("/__replace", { path, find: "<td>December 20, 2026</td>", with: "<td>January 10, 2027</td>" });
    await crawl([url]);
    await control("/__replace", { path, find: "</table><p><br>For more information about deadlines", with: "</table><p>An added paragraph.</p><p><br>For more information about deadlines" });
    await crawl([url]);

    expect(answers(path)).toEqual([200, 200, 200]); // each edit changed the ETag
    expect((await versions(url)).map((v) => [v.version, v.removed])).toEqual([[1, false], [2, false], [3, false]]);
    const { rows } = await pool.query<{ version: number; blocks: number; deadline: string; added: boolean; links: number }>(
      `SELECT v.version,
              (SELECT count(*)::int FROM blocks b WHERE b.version_id = v.id) AS blocks,
              (SELECT b.table_rows[2][2] FROM blocks b WHERE b.version_id = v.id AND b.type = 'table' AND b.table_header[1] = 'For Regular Admission to:') AS deadline,
              EXISTS (SELECT 1 FROM blocks b WHERE b.version_id = v.id AND b.text = 'An added paragraph.') AS added,
              (SELECT count(*)::int FROM links l WHERE l.version_id = v.id) AS links
         FROM versions v WHERE v.site = 'testsite' AND v.document_key = $1 ORDER BY v.version`,
      [url],
    );
    expect(rows.map((r) => [r.version, r.deadline, r.added])).toEqual([
      [1, "December 20, 2026", false],
      [2, "January 10, 2027", false],
      [3, "January 10, 2027", true],
    ]);
    expect(rows[2]!.blocks).toBe(rows[1]!.blocks + 1);
    expect(new Set(rows.map((r) => r.links)).size).toBe(1);
    expect(rows[0]!.links).toBeGreaterThan(10);
  });

  it("the cleaned document keeps the table as rows and columns, and every link, in scope or not", async () => {
    const url = `${server.url}/scenario/doc/${randomUUID().slice(0, 8)}`;
    await crawl([url]);
    const { rows: blocks } = await pool.query(
      "SELECT b.type, b.heading_level, b.text, b.table_header, b.table_rows FROM blocks b JOIN versions v ON v.id = b.version_id WHERE v.document_key = $1 ORDER BY b.position",
      [url],
    );
    expect(blocks.map((b) => b.type)).toEqual(["heading", "paragraph", "heading", "table", "list"]);
    expect(blocks[3]).toMatchObject({ table_header: ["Code", "Title", "Credits"], table_rows: [["TEST 101", "Crawling politely", "3"], ["TEST 102", "Keeping versions", "3"]] });
    const text = blocks.map((b) => b.text).join("\n");
    expect(text).not.toContain("Local test site"); // header and footer
    expect(text).not.toContain("Home"); // the menu
    const { rows: links } = await pool.query(
      "SELECT l.target_url FROM links l JOIN versions v ON v.id = l.version_id WHERE v.document_key = $1 ORDER BY l.position",
      [url],
    );
    expect(links.map((l) => l.target_url)).toEqual([
      `${server.url}/`, // the header's link
      `${server.url}/`, // the menu's
      `${server.url}/page/1`,
      `${server.url}/page/1`,
      "https://example.org/elsewhere",
    ]);
  });

  it("a job that runs twice adds nothing the second time", async () => {
    const url = `${server.url}/scenario/served-time/${randomUUID().slice(0, 8)}`;
    await crawl([url]);
    const rerun = await crawl([url]);
    expect(rerun).toMatchObject({ newVersions: 0, unchanged: 1 });
    expect(await versions(url)).toHaveLength(1);
  });

  it("a worker killed after saving the raw page but before its versions: the rerun gets a 304 and still writes version 1", async () => {
    const path = `/scenario/doc/${randomUUID().slice(0, 8)}`;
    const url = `${server.url}${path}`;
    const ctx = context();
    // The dead worker's half: the raw page (with the ETag) is saved, its versions never were.
    const page = await fetchStatic(url, { userAgent: USER_AGENT, timeoutMs: 5_000, beforeRedirect: async (target) => target });
    await ctx.store.savePage("testsite", page);
    expect(await versions(url)).toHaveLength(0);

    await crawlOne({ url, depth: 0 }, ctx);
    expect(answers(path)).toEqual([200, 304]);
    expect((await versions(url)).map((v) => v.version)).toEqual([1]);
  });

  it("an invalid page is rejected: not saved as a version, saved once as a rejection with its reason", async () => {
    const url = `${server.url}/scenario/empty/${randomUUID().slice(0, 8)}`;
    expect(await crawl([url])).toMatchObject({ rejected: 1, newVersions: 0 });
    await crawl([url]); // again: still one row
    expect(await versions(url)).toHaveLength(0);
    const { rows } = await pool.query("SELECT site, document_key, reason FROM rejections WHERE url = $1", [url]);
    expect(rows).toEqual([{ site: "testsite", document_key: url, reason: "title: is empty; blocks: has no content blocks" }]);
  });
});
