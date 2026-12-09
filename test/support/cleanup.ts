import type { Redis } from "ioredis";

import { crawlIndexKeys, crawlKeys } from "../../src/queue/crawlQueue.js";

/**
 * Each integration test deletes what it wrote (docs/testing.md); the
 * integration project's teardown fails the run if anything is left
 * (integration.global.ts). These are the deletes, in foreign-key order.
 */
interface Queryable {
  query(text: string, values?: unknown[]): Promise<unknown>;
}

/** Every row of one site: its versions with their blocks and links, its rejections, its raw pages. */
export async function deleteSiteRows(db: Queryable, site: string): Promise<void> {
  await deleteGraphRows(db, site);
  await db.query("DELETE FROM chunks WHERE version_id IN (SELECT id FROM versions WHERE site = $1)", [site]);
  await db.query("DELETE FROM links WHERE version_id IN (SELECT id FROM versions WHERE site = $1)", [site]);
  await db.query("DELETE FROM blocks WHERE version_id IN (SELECT id FROM versions WHERE site = $1)", [site]);
  await db.query("DELETE FROM versions WHERE site = $1", [site]);
  await db.query("DELETE FROM rejections WHERE site = $1", [site]);
  await db.query("DELETE FROM pages_raw WHERE site = $1", [site]);
}

/** Every row whose URL starts with `prefix` (a test site's address, e.g. http://localhost:59888/), whatever its site. */
export async function deleteRowsUnder(db: Queryable, prefix: string): Promise<void> {
  const like = `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  await db.query("DELETE FROM chunks WHERE version_id IN (SELECT id FROM versions WHERE url LIKE $1)", [like]);
  await db.query("DELETE FROM links WHERE version_id IN (SELECT id FROM versions WHERE url LIKE $1)", [like]);
  await db.query("DELETE FROM blocks WHERE version_id IN (SELECT id FROM versions WHERE url LIKE $1)", [like]);
  await db.query("DELETE FROM versions WHERE url LIKE $1", [like]);
  await db.query("DELETE FROM rejections WHERE url LIKE $1", [like]);
  await db.query("DELETE FROM pages_raw WHERE url LIKE $1", [like]);
}

/** A crawl's keys in Redis (its info, seen-set, done and failed sets) and its place in the crawl indexes. */
export async function deleteCrawlKeys(redis: Redis, crawlId: string, siteId?: string): Promise<void> {
  const keys = crawlKeys(crawlId);
  await redis.del(keys.info, keys.urls, keys.done, keys.failed, keys.changed);
  await redis.zrem(crawlIndexKeys.all, crawlId);
  if (siteId) await redis.zrem(crawlIndexKeys.site(siteId), crawlId);
}

/** Every key that starts with `prefix` (SCAN, never KEYS on a busy server). Returns how many were deleted. */
export async function deleteKeysUnder(redis: Redis, prefix: string): Promise<number> {
  let deleted = 0;
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix.replace(/[*?[\]\\]/g, (c) => `\\${c}`)}*`, "COUNT", 500);
    cursor = next;
    if (keys.length > 0) deleted += await redis.del(...keys);
  } while (cursor !== "0");
  return deleted;
}

/**
 * The graph rows of one site (Part C): its evidence, its rejections, and the
 * nodes and edges left with no evidence (its own keys start with "<site>:";
 * topics have no site, so the unsupported ones go too, as the updates rule
 * does). Extraction cache rows are removed by the test that wrote them.
 */
export async function deleteGraphRows(db: Queryable, site: string): Promise<void> {
  await db.query("DELETE FROM kg_rejections WHERE chunk_id IN (SELECT c.id FROM chunks c JOIN versions v ON v.id = c.version_id WHERE v.site = $1)", [site]);
  await db.query("DELETE FROM kg_pending WHERE site = $1", [site]);
  await db.query("DELETE FROM kg_evidence WHERE site = $1", [site]);
  await db.query("DELETE FROM kg_merges WHERE from_key LIKE $1 OR to_key LIKE $1", [`${site}:%`]);
  await db.query("DELETE FROM kg_edge e WHERE NOT EXISTS (SELECT 1 FROM kg_evidence v WHERE v.edge_id = e.id)");
  await db.query("DELETE FROM kg_node n WHERE NOT EXISTS (SELECT 1 FROM kg_evidence v WHERE v.node_id = n.id)");
}
