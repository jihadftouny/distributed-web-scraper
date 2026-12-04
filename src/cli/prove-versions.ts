import { parseArgs } from "node:util";

import { Redis } from "ioredis";
import pg from "pg";

import { createCrawlQueue, crawlProgress, newCrawlId, saveCrawlInfo, type CrawlInfo } from "../queue/crawlQueue.js";
import { RedisFrontier } from "../queue/redisFrontier.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * Proof for Step 5b (ADR-008): versions and change detection, against the
 * local test site (the brief allows editing local copies between crawls).
 *
 *   npm run prove:versions -- [--site-url http://testserver:4100] [--server-url http://localhost:4100]
 *
 * Needs the workers and the test site running (`docker compose up -d --build`;
 * or workers on the host with TEST_SITE_URL=http://localhost:4100 and
 * --site-url http://localhost:4100) and Postgres. Three crawls of the same
 * five pages, through the queue and the workers:
 *   1. the first crawl: every valid page gets version 1;
 *   2. after one page is edited and one now answers 404: the edited page gets
 *      version 2, the unchanged pages get no new version (one answers 304,
 *      one has no ETag and a new served time in its raw HTML), the 404 page
 *      gets a version marked removed, the invalid page is rejected again;
 *   3. nothing changed since crawl 2, which is what a job that runs twice
 *      sees: not one new row anywhere.
 * The pages are named after this run, so every run starts from version 1.
 */

const log = createLogger("prove-versions");
setLogLevel("info");

interface Page {
  name: string;
  path: string;
}

interface Snapshot {
  versions: Array<{ version: number; removed: boolean; content_hash: string | null; crawled_at: Date }>;
  rejections: Array<{ reason: string }>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "site-url": { type: "string", default: "http://testserver:4100" },
      "server-url": { type: "string", default: process.env.TEST_SERVER_HOST_URL ?? "http://localhost:4100" },
      "timeout-s": { type: "string", default: "120" },
    },
  });
  const siteUrl = values["site-url"].replace(/\/$/, "");
  const serverUrl = values["server-url"].replace(/\/$/, "");
  const timeoutMs = Number(values["timeout-s"]) * 1000;

  const run = Date.now().toString(36);
  const pages = {
    changed: { name: "edited between crawls", path: `/scenario/doc/${run}-changed` },
    same: { name: "unchanged (sends an ETag)", path: `/scenario/doc/${run}-same` },
    gone: { name: "answers 404 from crawl 2", path: `/scenario/doc/${run}-gone` },
    noisy: { name: "served time, no ETag", path: `/scenario/served-time/${run}-noisy` },
    invalid: { name: "no title, no content", path: `/scenario/empty/${run}-invalid` },
  } satisfies Record<string, Page>;
  const all = Object.values(pages);
  const urlOf = (page: Page): string => `${siteUrl}${page.path}`;

  const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: null });
  const queue = createCrawlQueue(redis);
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/scraper" });
  await db.connect();
  await fetch(`${serverUrl}/__reset`);

  async function crawl(label: string): Promise<void> {
    const crawl: CrawlInfo = { id: newCrawlId(), siteId: "testsite", maxPages: all.length, maxDepth: 0, mode: "incremental", startedAt: new Date().toISOString() };
    await saveCrawlInfo(redis, crawl);
    const frontier = new RedisFrontier(redis, queue, crawl);
    for (const page of all) await frontier.addIfNew(urlOf(page), 0);
    log.info("crawl queued", { label, crawlId: crawl.id, pages: all.length });
    const startedAt = Date.now();
    while (!(await crawlProgress(redis, crawl.id)).finished) {
      if (Date.now() - startedAt > timeoutMs) throw new Error(`${label} not finished after ${timeoutMs / 1000} s: are the workers running?`);
      await sleep(300);
    }
    const progress = await crawlProgress(redis, crawl.id);
    log.info("crawl finished", { label, crawlId: crawl.id, ...progress });
    if (progress.failed > 0) throw new Error(`${label}: ${progress.failed} job(s) failed; see the workers' logs`);
  }

  async function snapshot(page: Page): Promise<Snapshot> {
    const url = urlOf(page);
    const { rows: versions } = await db.query<Snapshot["versions"][number]>(
      "SELECT version, removed, content_hash, crawled_at FROM versions WHERE site = 'testsite' AND document_key = $1 ORDER BY version",
      [url],
    );
    const { rows: rejections } = await db.query<{ reason: string }>("SELECT reason FROM rejections WHERE site = 'testsite' AND url = $1", [url]);
    return { versions, rejections };
  }

  /** One page after the other: a single pg client runs one query at a time. */
  async function snapshots(): Promise<Map<Page, Snapshot>> {
    const result = new Map<Page, Snapshot>();
    for (const page of all) result.set(page, await snapshot(page));
    return result;
  }

  try {
    await crawl("crawl 1");
    const after1 = await snapshots();

    await fetch(`${serverUrl}/__edit?${new URLSearchParams({ path: pages.changed.path, text: "The second version: one sentence changed between crawls." })}`);
    await fetch(`${serverUrl}/__remove?${new URLSearchParams({ path: pages.gone.path, status: "404" })}`);
    log.info("between crawls: one page edited, one page removed", { edited: pages.changed.path, removed: pages.gone.path });

    await crawl("crawl 2");
    const after2 = await snapshots();
    await crawl("crawl 3");
    const after3 = await snapshots();

    const requests = (await (await fetch(`${serverUrl}/__requests`)).json()) as Array<{ path: string; status: number | null }>;
    const answers = (page: Page): string => requests.filter((r) => r.path === page.path).map((r) => String(r.status ?? "-")).join(", ");
    const count = (shot: Map<Page, Snapshot>, page: Page): number => shot.get(page)!.versions.length;
    const latest = (page: Page): string => {
      const s = after3.get(page)!;
      const v = s.versions.at(-1);
      if (!v) return s.rejections.length > 0 ? `rejected (${s.rejections.length} row): ${s.rejections[0]!.reason}` : "none";
      return `v${v.version}${v.removed ? " removed" : ""}`;
    };

    console.log("");
    console.log("Five test-site pages, crawled three times through the queue and the workers.");
    console.log("Between crawls 1 and 2: one page edited, one page now answers 404. Between 2 and 3: nothing.");
    console.log("");
    console.log(`  ${"page".padEnd(28)}${"site answered".padEnd(17)}${"versions 1/2/3".padEnd(16)}latest`);
    for (const page of all) {
      console.log(`  ${page.name.padEnd(28)}${answers(page).padEnd(17)}${`${count(after1, page)} / ${count(after2, page)} / ${count(after3, page)}`.padEnd(16)}${latest(page)}`);
    }

    const history = after3.get(pages.changed)!.versions;
    console.log("");
    console.log(`  History of the edited page (${urlOf(pages.changed)}):`);
    for (const v of history) console.log(`    v${v.version}  ${v.crawled_at.toISOString()}  hash ${v.content_hash?.slice(0, 12)}…`);
    const { rows: paragraphs } = await db.query<{ version: number; text: string }>(
      `SELECT v.version, b.text FROM blocks b JOIN versions v ON v.id = b.version_id
        WHERE v.site = 'testsite' AND v.document_key = $1 AND b.type = 'paragraph' ORDER BY v.version, b.position`,
      [urlOf(pages.changed)],
    );
    for (const p of paragraphs) console.log(`    v${p.version} paragraph: "${p.text}"`);

    const totals = (shot: Map<Page, Snapshot>): number => [...shot.values()].reduce((n, s) => n + s.versions.length + s.rejections.length, 0);
    const gone = after3.get(pages.gone)!.versions;
    const checks: Array<[string, boolean]> = [
      ["crawl 1: every valid page got version 1", [pages.changed, pages.same, pages.gone, pages.noisy].every((p) => count(after1, p) === 1)],
      ["the edited page got version 2, with a new hash", count(after2, pages.changed) === 2 && history[0]?.content_hash !== history[1]?.content_hash],
      ["the unchanged page answered 304 and got no new version", answers(pages.same).startsWith("200, 304") && count(after2, pages.same) === 1],
      ["the served-time page was downloaded again (no ETag) and got no new version: same cleaned content", answers(pages.noisy).startsWith("200, 200") && count(after2, pages.noisy) === 1],
      ["the 404 page got a version marked removed; version 1 is kept as it was", gone.length === 2 && gone[1]!.removed && !gone[0]!.removed && gone[0]!.content_hash !== null],
      ["the invalid page was never saved, and its rejection is one row", count(after3, pages.invalid) === 0 && after3.get(pages.invalid)!.rejections.length === 1],
      ["crawl 3 (nothing changed, as a job that runs twice sees it) added no row anywhere", totals(after3) === totals(after2)],
    ];
    console.log("");
    let ok = true;
    for (const [what, passed] of checks) {
      ok &&= passed;
      console.log(`${passed ? "PASS" : "FAIL"}  ${what}`);
    }
    console.log("");
    console.log(ok ? "PASS: versions follow content changes only; nothing is deleted; reruns add nothing." : "FAIL: see above.");
    log.info("proof finished", { ok, run });
    process.exitCode = ok ? 0 : 1;
  } finally {
    await db.end();
    await queue.close();
    redis.disconnect();
  }
}

main().catch((error: unknown) => {
  log.error("proof stopped with an error", { error });
  process.exitCode = 1;
});
