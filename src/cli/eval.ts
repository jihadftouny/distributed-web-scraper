import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { QueueEvents } from "bullmq";
import { Redis } from "ioredis";

import { TOKEN_COOKIE } from "../api/auth.js";
import type { Judgement } from "../eval/judge.js";
import { type EvalRow, recallAt, summarize } from "../eval/metrics.js";
import { createModelQueue, MODEL_QUEUE, waitedJobId } from "../queue/modelQueue.js";
import { loadConfig } from "../shared/config.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * Part B: runs the 30 questions of eval/questions.json against the API
 * (POST /ask, as the brief asks: "a script runs all questions against your
 * API") and reports, per category:
 *   - Recall@5: an expected source URL among the first 5 sources given;
 *   - answer correctness: graded by the LLM judge (eval/judge.ts, Gemini 3.8
 *     Flash, queued on the workers like every model call);
 *   - refusals: the share of each category refused.
 *
 *   npm run eval -- [--mode rag|graph|both] [--setting 1|2] [--only q01,q17] [--k 8] [--no-judge] [--api http://localhost:3000] [--tag baseline]
 *
 * Signs in with EVAL_USERNAME and EVAL_PASSWORD, else the API's viewer account
 * (VIEWER_USERNAME, VIEWER_PASSWORD), never printed, and sends
 * the login cookie with each question, the way the web UI does (ADR-016).
 * --k: how many sources reach the model (RAG: the hybrid top k; graph:
 * graphSourceBudget in graph/answer.ts). The default 8 names files as before;
 * another k adds -k<k> to the name (decision C5 sweep).
 * Results go to eval/results/<mode>-s<setting>[-k<k>]-<time>.json, with every
 * answer, its grade and the summary.
 */

const log = createLogger("eval");

interface Question {
  id: string;
  category: string;
  question: string;
  expected_answer: string;
  source_urls: string[];
}

interface AskReply {
  answer: string;
  refused: boolean;
  citations: { n: number; url: string }[];
  sources: { url: string }[];
  costUsd: number;
  rerankCostUsd?: number;
  durationMs: number;
  facts?: string[];
}

/** Signs in; returns the cookie to send back (the API sets it on login). */
async function login(api: string): Promise<string> {
  // EVAL_* first; otherwise the API's own viewer account from .env (VIEWER_PASSWORD, Dec 10). Never printed.
  const fromEval = Boolean(process.env.EVAL_USERNAME && process.env.EVAL_PASSWORD);
  const username = fromEval ? process.env.EVAL_USERNAME : (process.env.VIEWER_USERNAME ?? "viewer");
  const password = fromEval ? process.env.EVAL_PASSWORD : process.env.VIEWER_PASSWORD;
  if (!username || !password) throw new Error("EVAL_USERNAME and EVAL_PASSWORD (or VIEWER_PASSWORD) must be set (a viewer account is enough)");
  log.info("signing in", { username, from: fromEval ? "EVAL_USERNAME/EVAL_PASSWORD" : "VIEWER_USERNAME/VIEWER_PASSWORD" });
  const res = await fetch(`${api}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }) });
  log.info("POST /auth/login", { status: res.status });
  if (!res.ok) throw new Error(`login failed: HTTP ${res.status}`);
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${TOKEN_COOKIE}=`));
  if (!cookie) throw new Error("the login answer set no cookie");
  return cookie.split(";")[0]!;
}

async function ask(api: string, cookie: string, body: unknown): Promise<AskReply> {
  const startedAt = Date.now();
  for (let attempt = 1; ; attempt++) {
    let status = 0;
    try {
      const res = await fetch(`${api}/ask`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body), signal: AbortSignal.timeout(150_000) });
      status = res.status;
      log.info("POST /ask", { status, attempt, ms: Date.now() - startedAt });
      if (res.ok) return (await res.json()) as AskReply;
    } catch (error) {
      log.warn("POST /ask failed before an answer", { attempt, ms: Date.now() - startedAt, error });
    }
    if (attempt >= 3) throw new Error(`POST /ask failed: HTTP ${status}`);
    await new Promise((r) => setTimeout(r, 3_000 * attempt));
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      mode: { type: "string", default: "both" },
      setting: { type: "string", default: "1" },
      only: { type: "string" },
      "no-judge": { type: "boolean", default: false },
      api: { type: "string", default: process.env.EVAL_API_URL ?? "http://localhost:3000" },
      k: { type: "string", default: "8" },
      // A label for the run (Dec 9: baseline, c6, rerank, links...): added to the file name and the result.
      tag: { type: "string" },
    },
  });
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);
  const file = JSON.parse(readFileSync("eval/questions.json", "utf8")) as { questions: Question[] };
  const only = values.only ? new Set(values.only.split(",")) : null;
  const questions = file.questions.filter((q) => !only || only.has(q.id));
  const modes = values.mode === "both" ? ["rag", "graph"] : [values.mode];
  const setting = Number(values.setting);
  const k = Number(values.k);
  log.info("eval starting", { modes: modes.join(","), setting, k, questions: questions.length, judge: !values["no-judge"] });
  const cookie = await login(values.api);

  const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const eventsConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const events = new QueueEvents(MODEL_QUEUE, { connection: eventsConnection });
  const queue = createModelQueue(connection);
  try {
    await events.waitUntilReady();
    for (const mode of modes) {
      const startedAt = Date.now();
      const rows: EvalRow[] = [];
      for (const q of questions) {
        const reply = await ask(values.api, cookie, { question: q.question, mode, setting, k });
        const recall = q.category === "unanswerable" ? null : recallAt(5, reply.sources.map((s) => s.url), q.source_urls);
        let judgement: Judgement | null = null;
        if (!values["no-judge"]) {
          const job = await queue.add(
            "judge",
            { kind: "judge", question: q.question, expected: q.expected_answer, answer: reply.answer, refused: reply.refused },
            { jobId: waitedJobId("judge", q.id), attempts: 3, removeOnComplete: { age: 3600 } },
          );
          judgement = (await job.waitUntilFinished(events, 120_000)) as Judgement;
        }
        const row: EvalRow = {
          id: q.id,
          category: q.category,
          question: q.question,
          expected: q.expected_answer,
          answer: reply.answer,
          refused: reply.refused,
          citedUrls: [...new Set(reply.citations.map((c) => c.url))],
          top5: reply.sources.slice(0, 5).map((s) => s.url),
          recallAt5: recall,
          grade: judgement?.grade ?? null,
          judgeReason: judgement?.reason ?? "",
          askCostUsd: reply.costUsd,
          ...(reply.rerankCostUsd !== undefined ? { rerankCostUsd: reply.rerankCostUsd } : {}),
          judgeCostUsd: judgement?.usage.costUsd ?? 0,
          facts: reply.facts?.length ?? 0,
          ms: reply.durationMs,
        };
        rows.push(row);
        log.info("question done", { mode, id: q.id, category: q.category, refused: row.refused, recallAt5: row.recallAt5 ?? "n/a", grade: row.grade ?? "none", askCostUsd: row.askCostUsd.toFixed(5) });
      }
      const summary = summarize(rows);
      const cost = rows.reduce((n, r) => n + r.askCostUsd + r.judgeCostUsd, 0);
      const out = { mode, setting, k, ...(values.tag ? { tag: values.tag } : {}), at: new Date().toISOString(), judge: rows.some((r) => r.grade) ? "gemini-3.8-flash" : null, questions: rows.length, costUsd: cost, summary, rows };
      mkdirSync("eval/results", { recursive: true });
      const path = join("eval/results", `${mode}-s${setting}${k === 8 ? "" : `-k${k}`}${values.tag ? `-${values.tag.replace(/[^a-z0-9-]/gi, "")}` : ""}-${out.at.slice(0, 16).replace(/[:T-]/g, "")}.json`);
      writeFileSync(path, JSON.stringify(out, null, 2));
      log.info("eval run written", { mode, k, path, costUsd: cost.toFixed(4), s: Math.round((Date.now() - startedAt) / 1000) });
      console.log(`\n${mode.toUpperCase()} (setting ${setting}, k ${k})`);
      console.table(summary);
    }
  } finally {
    await queue.close();
    await events.close();
    eventsConnection.disconnect();
    connection.disconnect();
  }
}

main().catch((error: unknown) => {
  log.error("eval failed", { error, stack: error instanceof Error ? error.stack : undefined });
  process.exitCode = 1;
});
