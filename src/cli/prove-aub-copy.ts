import { parseArgs } from "node:util";

import { Redis } from "ioredis";

import { encodeDocumentId } from "../api/documentId.js";
import { describeChange, readVersions, type ExportBlock, type ExportDocument } from "../export/export.js";
import { createCrawlQueue, crawlProgress, newCrawlId, saveCrawlInfo, type CrawlInfo } from "../queue/crawlQueue.js";
import { RedisFrontier } from "../queue/redisFrontier.js";
import { createPool } from "../shared/db.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * A document with several real versions: the test site's copy of a real AUB
 * page (the undergraduate admissions page, saved Dec 2; src/testserver/copies),
 * crawled three times through the queue and the workers, with a small,
 * realistic edit made on the test server between crawls.
 *
 *   npm run prove:aub-copy -- [--site-url http://testserver:4100] [--server-url http://localhost:4100]
 *
 * Needs the compose stack (`docker compose up -d --build`: the workers, the
 * test site with the copy, Redis, Postgres).
 *   crawl 1: the copy as saved                          -> version 1
 *   edit:    one deadline in its table changes (December 20, 2026 -> January 10, 2027)
 *   crawl 2:                                            -> version 2
 *   edit:    a paragraph is added under that table
 *   crawl 3:                                            -> version 3
 * Each crawl is an ordinary incremental crawl: the saved ETag goes back, and
 * the site answers 200 because the edit changed the page (and its ETag).
 * The copy's address carries this run's id, so every run starts at version 1;
 * `npm run export` picks the latest run's document for several-versions.json.
 */

const log = createLogger("prove-aub-copy");
setLogLevel("info");

const COPY = "aub-admissions";
/** Edit 1: the regular admission deadline for the fall term of 2027-28 moves (one cell of the deadlines table). */
const EDIT_DEADLINE = { find: "<td>December 20, 2026</td>", with: "<td>January 10, 2027</td>" };
/** Edit 2: a paragraph added right under the deadlines table, before the "more information" line. */
const ADDED_PARAGRAPH = "Applications for the fall term of academic year 2027-28 received after the deadline are considered only if places remain in the program.";
const EDIT_PARAGRAPH = {
  find: "</table><p><br>For more information about deadlines",
  with: `</table><p>${ADDED_PARAGRAPH}</p><p><br>For more information about deadlines`,
};
const DEADLINE_HEADER = ["For Regular Admission to:", "Deadline"];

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
  const path = `/copies/${COPY}/${run}`;
  const url = `${siteUrl}${path}`;
  log.info("proof starting", { url, serverUrl, run });

  const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: null });
  const queue = createCrawlQueue(redis);
  const pool = createPool(process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/scraper");

  /** One crawl of the copy through the queue and the workers, waited on until it's done. */
  async function crawl(label: string): Promise<ExportDocument[]> {
    const crawl: CrawlInfo = { id: newCrawlId(), siteId: "testsite", maxPages: 1, maxDepth: 0, mode: "incremental", startedAt: new Date().toISOString() };
    await saveCrawlInfo(redis, crawl);
    await new RedisFrontier(redis, queue, crawl).addIfNew(url, 0);
    log.info("crawl queued", { label, crawlId: crawl.id, url });
    const startedAt = Date.now();
    while (!(await crawlProgress(redis, crawl.id)).finished) {
      if (Date.now() - startedAt > timeoutMs) throw new Error(`${label} not finished after ${timeoutMs / 1000} s: are the workers running?`);
      await sleep(300);
    }
    const progress = await crawlProgress(redis, crawl.id);
    if (progress.failed > 0) throw new Error(`${label}: the job failed; see the workers' logs`);
    const versions = await readVersions(pool, "testsite", url);
    if (versions.length === 0) throw new Error(`${label}: no version saved for ${url}. Does the test site serve the copy? (docker compose up -d --build testserver)`);
    log.info("crawl finished", { label, crawlId: crawl.id, ms: Date.now() - startedAt, versions: versions.length });
    return versions;
  }

  /** An edit on the test server (/__replace); it must hit exactly one place on the page. */
  async function editCopy(what: string, edit: { find: string; with: string }): Promise<void> {
    const res = await fetch(`${serverUrl}/__replace?${new URLSearchParams({ path, find: edit.find, with: edit.with })}`);
    const body = (await res.json()) as { matches?: number; error?: string };
    if (!res.ok || body.matches !== 1) throw new Error(`edit "${what}" failed: HTTP ${res.status} ${JSON.stringify(body)}`);
    log.info("copy edited on the test server", { what, path });
  }

  try {
    await crawl("crawl 1");
    await editCopy("one deadline changed", EDIT_DEADLINE);
    await crawl("crawl 2");
    await editCopy("a paragraph added", EDIT_PARAGRAPH);
    const versions = await crawl("crawl 3");

    const requests = (await (await fetch(`${serverUrl}/__requests`)).json()) as Array<{ path: string; status: number | null }>;
    const answers = requests.filter((r) => r.path === path).map((r) => r.status);
    const deadlines = (doc: ExportDocument): ExportBlock | undefined => doc.blocks.find((b) => b.type === "table" && b.header?.join("|") === DEADLINE_HEADER.join("|"));
    const fallRow = (doc: ExportDocument): string => deadlines(doc)?.rows?.find((r) => r[0] === "Fall term of academic year 2027-28")?.join(" | ") ?? "(no row)";
    const changes = versions.map((doc, i) => describeChange(versions[i - 1], doc));

    console.log("");
    console.log(`A copy of a real AUB page (the admissions page), served by the local test site at ${url},`);
    console.log("crawled three times through the queue and the workers, edited on the test server between crawls.");
    console.log("");
    for (const [i, doc] of versions.entries()) {
      const tables = doc.blocks.filter((b) => b.type === "table").length;
      console.log(`  v${doc.version}  ${doc.crawledAt}  hash ${doc.contentHash?.slice(0, 12)}…  ${doc.blocks.length} blocks, ${tables} tables, ${doc.links.length} links`);
      console.log(`      deadlines table, fall 2027-28: ${fallRow(doc)}`);
      console.log(`      what changed: ${changes[i]}`);
    }
    console.log("");
    console.log(`  The site answered: ${answers.join(", ")}`);
    const id = encodeDocumentId("testsite", url);
    console.log(`  The document: GET /documents/${id}/versions (API), http://localhost:8080/documents/${id} (UI)`);

    const [v1, v2, v3] = versions;
    const checks: Array<[string, boolean]> = [
      ["three versions, all with content, three different hashes", versions.length === 3 && versions.every((v) => !v.removed) && new Set(versions.map((v) => v.contentHash)).size === 3],
      ["every version keeps the deadlines table (with its header row) and its links", versions.every((v) => deadlines(v) !== undefined && v.links.length > 0 && v.links.length === v1!.links.length)],
      ["v2: only the deadline changed, December 20, 2026 to January 10, 2027", changes[1] === 'table changed: row "Fall term of academic year 2027-28 | December 20, 2026" now "Fall term of academic year 2027-28 | January 10, 2027"'],
      [
        "v3: one paragraph added under the table, nothing else changed",
        changes[2]?.startsWith("paragraph added: ") === true &&
          !changes[2].includes("; ") &&
          v3!.blocks.length === v2!.blocks.length + 1 &&
          v3!.blocks.some((b) => b.type === "paragraph" && b.text === ADDED_PARAGRAPH),
      ],
      ["the site answered 200 each time (each edit changed the page and its ETag)", answers.length === 3 && answers.every((status) => status === 200)],
    ];
    console.log("");
    let ok = true;
    for (const [what, passed] of checks) {
      ok &&= passed;
      console.log(`${passed ? "PASS" : "FAIL"}  ${what}`);
    }
    console.log("");
    console.log(ok ? "PASS: three real versions of a copy of an AUB page, each with its blocks (the table included) and links." : "FAIL: see above.");
    log.info("proof finished", { ok, run, url });
    process.exitCode = ok ? 0 : 1;
  } finally {
    await pool.end();
    await queue.close();
    redis.disconnect();
  }
}

main().catch((error: unknown) => {
  log.error("proof stopped with an error", { error });
  process.exitCode = 1;
});
