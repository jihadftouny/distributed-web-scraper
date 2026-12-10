import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

import { QueueEvents } from "bullmq";
import { Redis } from "ioredis";

import {
  createCrawlQueue,
  crawlProgress,
  newCrawlId,
  saveCrawlInfo,
  type CrawlInfo,
} from "../queue/crawlQueue.js";
import {
  askJobId,
  createModelQueue,
  enqueueIndexJobs,
  MODEL_QUEUE,
} from "../queue/modelQueue.js";
import { RedisFrontier } from "../queue/redisFrontier.js";
import type { Answer } from "../rag/answer.js";
import { createPool } from "../shared/db.js";
import { createLogger, setLogLevel, setLogSink } from "../shared/logger.js";

/**
 * The brief's video item "a changed page updating the answer", live.
 *
 *   npm run demo:changed-page -- [--site-url http://testserver:4100] [--server-url http://localhost:4100]
 *
 * The real catalogs don't change on demand, so this uses the test site's copy
 * of a real AUB page (the undergraduate admissions page, the same copy as
 * `prove:aub-copy`), at an address carrying this run's id:
 *   1. crawl it through the queue and the workers           -> version 1
 *   2. index version 1 (an ordinary index job on the model queue)
 *   3. ask the deadline question                             -> "December 20, 2026", citing v1
 *   4. change that deadline on the test server (/__replace)
 *   5. crawl again                                           -> version 2
 *   6. index version 2
 *   7. ask the same question                                 -> "January 10, 2027", citing v2
 * Only the latest version of a page is searched (rag/current.ts), so step 7
 * can't see version 1's chunks. The test site isn't one of the indexed sites
 * (a crawl of it never queues index jobs by itself), so this command queues
 * the index job itself, and the question is asked with the site filter.
 *
 * Needs the compose stack and a model worker with the Gemini key (the same
 * setup as the Ask page). Cost per run: one page embedded twice and two
 * answers, well under one cent.
 */

const log = createLogger("demo-changed-page");
setLogLevel("info");

const COPY = "aub-admissions";
const QUESTION =
  "What is the regular admission deadline for the fall term of academic year 2027-28? Cite the source.";
const OLD_DEADLINE = "December 20, 2026";
const NEW_DEADLINE = "January 10, 2027";
const EDIT = {
  find: `<td>${OLD_DEADLINE}</td>`,
  with: `<td>${NEW_DEADLINE}</td>`,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface AskedRound {
  answer: Pick<Answer, "answer" | "refused">;
  /** The versions of the demo page among the chunks the model was given. */
  versionsUsed: number[];
}

/** The demo's verdict (pure): what must be true of the two answers. */
export function demoChecks(
  before: AskedRound,
  after: AskedRound,
): Array<[string, boolean]> {
  return [
    [
      `before the change: answered with ${OLD_DEADLINE}`,
      !before.answer.refused && before.answer.answer.includes(OLD_DEADLINE),
    ],
    [
      "before the change: the answer came from version 1",
      before.versionsUsed.length > 0 &&
        before.versionsUsed.every((v) => v === 1),
    ],
    [
      `after the change: answered with ${NEW_DEADLINE}`,
      !after.answer.refused && after.answer.answer.includes(NEW_DEADLINE),
    ],
    [
      `after the change: the old date is gone from the answer`,
      !after.answer.answer.includes(OLD_DEADLINE),
    ],
    [
      "after the change: only version 2 was used (version 1's chunks are no longer searched)",
      after.versionsUsed.length > 0 && after.versionsUsed.every((v) => v === 2),
    ],
  ];
}

/** Every log line (all levels) appended to a file instead of the console. */
export function sendLogsToFile(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  setLogSink((line) => appendFileSync(file, line + "\n"));
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "site-url": { type: "string", default: "http://testserver:4100" },
      "server-url": {
        type: "string",
        default: process.env.TEST_SERVER_HOST_URL ?? "http://localhost:4100",
      },
      "timeout-s": { type: "string", default: "180" },
      // Log lines go to this file so the screen shows only the demo (it is recorded for the video); "-" keeps them on the console.
      "log-file": { type: "string", default: "logs/demo-changed-page.log" },
    },
  });
  if (values["log-file"] !== "-") sendLogsToFile(values["log-file"]);
  const siteUrl = values["site-url"].replace(/\/$/, "");
  const serverUrl = values["server-url"].replace(/\/$/, "");
  const timeoutMs = Number(values["timeout-s"]) * 1000;
  const run = Date.now().toString(36);
  const path = `/copies/${COPY}/${run}`;
  const url = `${siteUrl}${path}`;
  const demoStarted = Date.now();
  log.info("demo starting", { url, serverUrl, run, question: QUESTION });

  const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const eventsConnection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const crawlQueue = createCrawlQueue(redis);
  const modelQueue = createModelQueue(redis);
  const events = new QueueEvents(MODEL_QUEUE, { connection: eventsConnection });
  const pool = createPool(
    process.env.DATABASE_URL ??
      "postgres://postgres:postgres@localhost:5432/scraper",
  );

  async function crawl(
    label: string,
  ): Promise<{ versionId: string; version: number }> {
    const startedAt = Date.now();
    const info: CrawlInfo = {
      id: newCrawlId(),
      siteId: "testsite",
      maxPages: 1,
      maxDepth: 0,
      mode: "incremental",
      startedAt: new Date().toISOString(),
    };
    await saveCrawlInfo(redis, info);
    await new RedisFrontier(redis, crawlQueue, info).addIfNew(url, 0);
    log.info("crawl queued", { label, crawlId: info.id, url });
    while (!(await crawlProgress(redis, info.id)).finished) {
      if (Date.now() - startedAt > timeoutMs)
        throw new Error(
          `${label} not finished after ${timeoutMs / 1000} s: are the workers running?`,
        );
      await sleep(300);
    }
    if ((await crawlProgress(redis, info.id)).failed > 0)
      throw new Error(`${label}: the crawl job failed; see the workers' logs`);
    const { rows } = await pool.query<{ id: string; version: number }>(
      "SELECT id, version FROM versions WHERE site = 'testsite' AND url = $1 ORDER BY version DESC LIMIT 1",
      [url],
    );
    if (!rows[0])
      throw new Error(
        `${label}: no version saved for ${url}. Does the test site serve the copy? (docker compose up -d --build testserver)`,
      );
    log.info("crawl finished", {
      label,
      version: rows[0].version,
      versionId: rows[0].id,
      ms: Date.now() - startedAt,
    });
    return { versionId: rows[0].id, version: Number(rows[0].version) };
  }

  async function index(versionId: string): Promise<number> {
    const startedAt = Date.now();
    await enqueueIndexJobs(modelQueue, [versionId], [1]);
    log.info("index job queued", { versionId, setting: 1 });
    for (;;) {
      const { rows } = await pool.query<{ n: string }>(
        "SELECT count(*) AS n FROM chunks WHERE version_id = $1 AND setting = 1",
        [versionId],
      );
      const n = Number(rows[0]!.n);
      if (n > 0) {
        // The index job then puts the version on the graph's waiting list (decision C3); wait for that (a few seconds at most) so cleanUp() can take it off.
        for (let i = 0; i < 20; i++) {
          const pending = await pool.query<{ n: string }>(
            "SELECT count(*) AS n FROM kg_pending WHERE version_id = $1",
            [versionId],
          );
          if (Number(pending.rows[0]!.n) > 0) break;
          await sleep(250);
        }
        log.info("version indexed", {
          versionId,
          chunks: n,
          ms: Date.now() - startedAt,
        });
        return n;
      }
      if (Date.now() - startedAt > timeoutMs)
        throw new Error(
          `index of version ${versionId} not done after ${timeoutMs / 1000} s: is a model worker running?`,
        );
      await sleep(500);
    }
  }

  /**
   * The demo's copies are the only test-site pages ever indexed. Earlier runs'
   * copies would be searched too (each run is its own page), and the index job
   * puts every indexed page on the graph's waiting list, where a batch sent by
   * hand would extract it into the real graph. So: take the demo copies off the
   * waiting list, and drop earlier runs' chunks (never one with graph evidence).
   */
  async function cleanUp(keepUrl: string | null): Promise<void> {
    const copies =
      "SELECT id FROM versions WHERE site = 'testsite' AND url LIKE '%/copies/aub-admissions/%'";
    const pending = await pool.query(
      `DELETE FROM kg_pending WHERE version_id IN (${copies})`,
    );
    const chunks = await pool.query(
      `DELETE FROM chunks c WHERE c.version_id IN (${copies} AND ($1::text IS NULL OR url <> $1))
         AND NOT EXISTS (SELECT 1 FROM kg_evidence e WHERE e.chunk_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM kg_rejections r WHERE r.chunk_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM kg_batch_items b WHERE b.chunk_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM kg_reasks q WHERE q.chunk_id = c.id)`,
      [keepUrl],
    );
    log.info("demo copies cleaned up", {
      waitingListRowsRemoved: pending.rowCount ?? 0,
      earlierChunksRemoved: chunks.rowCount ?? 0,
      kept: keepUrl ?? "none",
    });
  }

  async function ask(label: string): Promise<AskedRound> {
    const startedAt = Date.now();
    const job = await modelQueue.add(
      "ask",
      { kind: "ask", question: QUESTION, site: "testsite", setting: 1, k: 8 },
      {
        jobId: askJobId(QUESTION),
        attempts: 3,
        removeOnComplete: { age: 3600 },
      },
    );
    log.info("question queued", { label, jobId: job.id });
    const answer = (await job.waitUntilFinished(events, timeoutMs)) as Answer;
    const versionsUsed = answer.sources
      .filter((s) => s.url === url)
      .map((s) => s.version);
    log.info("answered", {
      label,
      refused: answer.refused,
      citations: answer.citations.length,
      versionsUsed: versionsUsed.join(","),
      costUsd: answer.costUsd.toFixed(6),
      ms: Date.now() - startedAt,
    });
    console.log(`\n${label}`);
    console.log(`  Q: ${QUESTION}`);
    console.log(`  A: ${answer.refused ? "REFUSED: " : ""}${answer.answer}`);
    for (const c of answer.citations)
      console.log(
        `  [${c.n}] ${c.url}  (version ${answer.sources.find((s) => s.url === c.url)?.version ?? "?"})\n      "${c.snippet}"`,
      );
    return { answer, versionsUsed };
  }

  try {
    await events.waitUntilReady();
    await cleanUp(null);
    console.log(
      `\nA copy of AUB's admissions page on the local test site:\n  ${url}`,
    );

    const v1 = await crawl("crawl 1");
    await index(v1.versionId);
    const before = await ask(
      `BEFORE: the page as crawled (version ${v1.version})`,
    );

    const res = await fetch(
      `${serverUrl}/__replace?${new URLSearchParams({ path, find: EDIT.find, with: EDIT.with })}`,
    );
    const body = (await res.json()) as { matches?: number };
    if (!res.ok || body.matches !== 1)
      throw new Error(
        `the edit failed: HTTP ${res.status} ${JSON.stringify(body)}`,
      );
    log.info("page changed on the test server", {
      path,
      from: OLD_DEADLINE,
      to: NEW_DEADLINE,
    });
    console.log(
      `\nTHE PAGE CHANGES: the deadline ${OLD_DEADLINE} becomes ${NEW_DEADLINE}. Crawl again, re-index, ask again.`,
    );

    const v2 = await crawl("crawl 2");
    await index(v2.versionId);
    const after = await ask(
      `AFTER: the page re-crawled (version ${v2.version})`,
    );
    await cleanUp(url);

    console.log("");
    let ok = true;
    for (const [what, passed] of demoChecks(before, after)) {
      ok &&= passed;
      console.log(`${passed ? "PASS" : "FAIL"}  ${what}`);
    }
    console.log(
      ok
        ? "\nPASS: the page changed, and the answer changed with it."
        : "\nFAIL: see above.",
    );
    log.info("demo finished", { ok, run, ms: Date.now() - demoStarted });
    process.exitCode = ok ? 0 : 1;
  } finally {
    await pool.end();
    await crawlQueue.close();
    await modelQueue.close();
    await events.close();
    eventsConnection.disconnect();
    redis.disconnect();
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("demo-changed-page.ts")) {
  main().catch((error: unknown) => {
    log.error("demo stopped with an error", { error });
    console.error(
      `\nThe demo stopped: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}
