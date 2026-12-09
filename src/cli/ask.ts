import { parseArgs } from "node:util";

import { QueueEvents } from "bullmq";
import { Redis } from "ioredis";

import { askJobId, createModelQueue, MODEL_QUEUE } from "../queue/modelQueue.js";
import type { Answer } from "../rag/answer.js";
import type { ChunkSetting } from "../rag/chunk.js";
import { loadConfig } from "../shared/config.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * One question, answered by a worker (the brief: model calls run as queued
 * jobs, never in the caller). Queues an "ask" job, waits for it, prints the
 * answer with its numbered citations (URL and snippet) and the chunks used.
 *
 *   npm run ask -- "What are the prerequisites for CPSC 3650?" [--site yale] [--setting 1] [--k 8] [--json]
 */

const log = createLogger("ask-cli");

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { site: { type: "string" }, setting: { type: "string", default: "1" }, k: { type: "string", default: "8" }, json: { type: "boolean", default: false } },
  });
  const question = positionals.join(" ").trim();
  if (question === "") throw new Error('Usage: npm run ask -- "question" [--site yale] [--setting 1|2] [--k 8] [--json]');
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);
  const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  // QueueEvents blocks on its own connection; a connection passed in is not
  // closed by events.close(), so it is kept here and closed below (without
  // that, the process never exits after printing the answer).
  const eventsConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const events = new QueueEvents(MODEL_QUEUE, { connection: eventsConnection });
  const queue = createModelQueue(connection);
  try {
    await events.waitUntilReady();
    const setting = Number(values.setting) as ChunkSetting;
    const job = await queue.add("ask", { kind: "ask", question, site: values.site, setting, k: Number(values.k) }, { jobId: askJobId(question), attempts: 3, removeOnComplete: { age: 3600 } });
    log.info("question queued", { jobId: job.id, site: values.site ?? "all", setting });
    const answer = (await job.waitUntilFinished(events, 180_000)) as Answer;
    if (values.json) {
      console.log(JSON.stringify(answer, null, 2));
      return;
    }
    console.log(`\nQ: ${answer.question}\n\n${answer.refused ? "REFUSED: " : ""}${answer.answer}\n`);
    for (const c of answer.citations) console.log(`[${c.n}] ${c.url}\n    "${c.snippet}"${c.snippetVerified ? "" : " (snippet replaced: the model's wasn't in the source)"}`);
    if (answer.removedCitations.length > 0) console.log(`\nCitations removed (no such source): ${answer.removedCitations.join(", ")}`);
    console.log("\nChunks given to the model (fused rank: vector rank / keyword rank):");
    answer.sources.forEach((s, i) => console.log(`  ${i + 1}. [${s.site}] ${s.title}  v${s.version}  (${s.vectorRank ?? "-"} / ${s.keywordRank ?? "-"})`));
    console.log(`\ncost $${answer.costUsd.toFixed(5)}, ${answer.durationMs} ms`);
  } finally {
    await queue.close();
    await events.close();
    eventsConnection.disconnect();
    connection.disconnect();
  }
}

main().catch((error: unknown) => {
  log.error("ask failed", { error, stack: error instanceof Error ? error.stack : undefined });
  process.exitCode = 1;
});
