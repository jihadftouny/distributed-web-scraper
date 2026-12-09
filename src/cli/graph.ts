import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { Redis } from "ioredis";

import { createExtractBatchModel, createExtractModel, extractModelName, modelSettings } from "../models/index.js";
import { PRICES_PER_MILLION } from "../models/pricing.js";
import { createModelQueue, enqueueExtractJobs, type ModelJobData } from "../queue/modelQueue.js";
import { CURRENT_VERSION_SQL, INDEXED_SITES } from "../rag/current.js";
import { loadConfig } from "../shared/config.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { createLogger, setLogLevel } from "../shared/logger.js";
import { codesIn } from "../graph/retrieve.js";
import { extractRequest, type ExtractThinking, GRAPH_SETTING, loadChunkContext } from "../graph/pipeline.js";
import { type BatchText, type ItemMode, type JobRow, pollJob, splitIntoJobs, submitJob, takenHashes, writeCachedChunks } from "../graph/batch.js";
import type { Fact } from "../graph/facts.js";
import { validateExtraction } from "../graph/extract.js";
import { jsonFailures, type ReaskResult, reaskJsonFailure } from "../graph/reask.js";
import { recordUsage } from "../rag/indexer.js";
import { PENDING_RATE_PER_TEXT, reextractPending } from "../graph/pending.js";
import { crawlChangeRates } from "../queue/changeRate.js";
import { spanMatchMode } from "../graph/closeMatch.js";
import { recheckRejections, removeAdmitted } from "../graph/closeRecheck.js";
import { buildLinkEdges, removeLinkEdges } from "../graph/links.js";
import type { Queue } from "bullmq";

/**
 * The knowledge graph from the command line (Part C). Every model call runs
 * as a queued job on the workers (the brief); this command only queues jobs,
 * waits, and reads the tables.
 *
 *   npm run graph -- estimate --sample 30        extract a sample for real, then price the rest
 *   npm run graph -- extract [--sites aub,yale] [--subset eval] [--limit N] [--wait]
 *   npm run graph -- stats                       nodes, edges, evidence, rejections, merges
 *   npm run graph -- merges --out <file>         the merges, loose first: the hand check's sample
 *   npm run graph -- thinking-test --sample 30 --out <file> [--thinking lowest|default] [--max-usd 0.15] [--chunks 725,2154]
 *       a measurement, not part of the graph: the estimate's sample extracted
 *       again with the lowest thinking level (or, --thinking default, the
 *       model's own default: the control run), compared with the cached
 *       extraction of the same texts (facts, rejections, JSON failures).
 *       Calls the model in this process (the one exception to "every model
 *       call is a queued job"), so nothing is written to the graph or the
 *       cache; each call is still recorded in model_calls, purpose
 *       'extract-thinking-test'. Stops before a call once --max-usd is spent.
 *       Uses the extractor's model (GEMINI_EXTRACT_MODEL when set): the cheap
 *       model test of Dec 8 runs the same sample through it. The "before"
 *       columns compare with that model's own cached extraction, if any.
 *       Uses the prompt version GEMINI_EXTRACT_PROMPT picks (1 by default),
 *       like estimate and extract (the cache is per prompt version too).
 *       --chunks: these chunk ids instead of the sample (one per distinct
 *       text), for the heavy requirement listings of the prompt v3 test.
 *       Each row also counts PROGRAM_REQUIRES edges (and the elective ones).
 *
 * The Batch API (Dec 8, 2026; graph/batch.ts): the same extraction at half
 * the price, answered later. Runs in this process, never on the model queue.
 *   npm run graph -- batch-plan [--count-sample 100]       the work left, its real tokens (countTokens), the jobs and the cost; sends nothing
 *   npm run graph -- batch-submit --label L (--chunks 1,2 | --all) [--max-job-tokens 2500000] [--max-enqueued 7000000] [--max-usd 13.5] [--rate 0.001795]
 *       records and submits the jobs (L-1, L-2...). --chunks: texts already
 *       cached are sent as 'compare' items (the pilot: compared, never stored
 *       in the graph), the others as 'ingest'. Refuses when the batch spend so
 *       far + the jobs in flight + these would pass --max-usd, or when the
 *       tokens in flight would pass --max-enqueued. The cap is the smaller of
 *       --max-usd and what the Google project's cap leaves (--project-cap 20,
 *       minus all spend in model_calls and --unrecorded-usd, minus --margin 1.5
 *       kept for the evals).
 *   npm run graph -- batch-poll [--interval-min 10] [--once]   polls, downloads, applies the answers; resumable
 *   npm run graph -- batch-write [--concurrency 4]   writes every cached, not yet written chunk into the graph
 *   npm run graph -- batch-compare --label L --out <file>   compare items against the synchronous cache
 *   npm run graph -- batch-status
 *
 * Decision C3 (Dec 9, 2026; graph/pending.ts): a new version's re-read waits on a list.
 *   npm run graph -- reextract-pending [--dry-run] [--max-usd 0.15] [--label L]
 *       writes the waiting texts already cached (free), sends the rest as ONE
 *       batch job (refused above --max-usd at $0.00069 a text); after
 *       batch-poll, run it again to write the answers and empty the list
 *   npm run graph -- change-rate [--limit 50]   pages done and pages changed per crawl
 *
 * Decision C6 (Dec 9, 2026; graph/closeMatch.ts, graph/closeRecheck.ts): no model call.
 *   npm run graph -- close-match            counts the stored span rejections the close rule would admit
 *   GRAPH_SPAN_MATCH=close npm run graph -- close-match --apply   admits them (kg_close_admitted) and writes their chunks again
 *   npm run graph -- close-match --remove   takes every admitted fact out again (the graph as before)
 *
 * Bonus 2 (Dec 9, 2026; graph/links.ts): Phase 1's links as Page nodes and LINKS_TO edges, no model call.
 *   npm run graph -- link-edges [--sites aub,yale]   builds (or rebuilds) them; walked only with LINK_EDGES=on
 *   npm run graph -- link-edges --remove              takes them out
 *
 * --subset eval: only the chunks the 30 eval questions need: the documents
 * on their source URLs, plus the courses those chunks name (their
 * neighbours), plus any chunk naming a course a question names.
 */

const log = createLogger("graph-cli");

interface Chunk {
  id: string;
  site: string;
  content_hash: string;
  token_count: number;
}

async function currentChunks(pool: Pool, sites: string[]): Promise<Chunk[]> {
  const { rows } = await pool.query<Chunk>(
    `SELECT c.id, v.site, c.content_hash, c.token_count FROM chunks c JOIN versions v ON v.id = c.version_id
      WHERE c.setting = $1 AND v.site = ANY($2::text[]) AND ${CURRENT_VERSION_SQL} ORDER BY c.id`,
    [GRAPH_SETTING, sites],
  );
  return rows;
}

/** The chunks the eval questions need (see the header). */
async function evalSubset(pool: Pool, sites: string[]): Promise<Chunk[]> {
  const questions = JSON.parse(readFileSync("eval/questions.json", "utf8")) as { questions: { question: string; source_urls: string[] }[] };
  const urls = [...new Set(questions.questions.flatMap((q) => q.source_urls.map((u) => u.toLowerCase())))];
  const codes = [...new Set(questions.questions.flatMap((q) => codesIn(q.question)))];
  const all = await currentChunks(pool, sites);
  const { rows: onPages } = await pool.query<{ id: string; text: string }>(
    `SELECT c.id, c.text FROM chunks c JOIN versions v ON v.id = c.version_id
      WHERE c.setting = $1 AND lower(v.url) = ANY($2::text[]) AND ${CURRENT_VERSION_SQL}`,
    [GRAPH_SETTING, urls],
  );
  // Neighbours: the course documents whose code those chunks (and the questions) name; Yale's old numbers with a 0 added too.
  const named = new Set(codes);
  for (const r of onPages) for (const c of codesIn(r.text)) named.add(c);
  const withZero = [...named].flatMap((c) => (/^[A-Z&]+ \d{3}$/.test(c) ? [c, `${c}0`] : [c]));
  const { rows: neighbours } = await pool.query<{ id: string }>(
    `SELECT c.id FROM chunks c JOIN versions v ON v.id = c.version_id
      WHERE c.setting = $1 AND v.course_code = ANY($2::text[]) AND ${CURRENT_VERSION_SQL}`,
    [GRAPH_SETTING, withZero],
  );
  const { rows: mentioning } = codes.length
    ? await pool.query<{ id: string }>(
        `SELECT c.id FROM chunks c JOIN versions v ON v.id = c.version_id
          WHERE c.setting = $1 AND c.text ~ $2 AND ${CURRENT_VERSION_SQL}`,
        [GRAPH_SETTING, codes.map((c) => c.replace(/[&]/g, "\\&")).join("|")],
      )
    : { rows: [] };
  const ids = new Set([...onPages, ...neighbours, ...mentioning].map((r) => r.id));
  const subset = all.filter((c) => ids.has(c.id));
  log.info("eval subset", { questions: questions.questions.length, sourceUrls: urls.length, questionCodes: codes.length, onSourcePages: onPages.length, namedCodes: named.size, neighbours: neighbours.length, mentioning: mentioning.length, chunks: subset.length });
  return subset;
}

/** Waits until the model queue has nothing left to run, logging progress every 10 s. */
async function waitForQueue(queue: Queue<ModelJobData>, label: string, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    const counts = await queue.getJobCounts("waiting", "active", "delayed", "prioritized", "failed", "completed");
    const left = (counts.waiting ?? 0) + (counts.active ?? 0) + (counts.delayed ?? 0) + (counts.prioritized ?? 0);
    log.info("queue", { label, left, active: counts.active ?? 0, failed: counts.failed ?? 0, completed: counts.completed ?? 0, s: Math.round((Date.now() - startedAt) / 1000) });
    if (left === 0) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`gave up waiting after ${timeoutMs / 1000} s with ${left} jobs left (they keep running on the workers)`);
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

async function spent(pool: Pool, since: Date): Promise<{ calls: number; cost: number; input: number; output: number }> {
  const { rows } = await pool.query<{ calls: string; cost: string | null; input: string | null; output: string | null }>(
    "SELECT count(*) AS calls, sum(cost_usd) AS cost, sum(input_tokens) AS input, sum(output_tokens) AS output FROM model_calls WHERE purpose = 'extract' AND at >= $1",
    [since],
  );
  const r = rows[0]!;
  return { calls: Number(r.calls), cost: Number(r.cost ?? 0), input: Number(r.input ?? 0), output: Number(r.output ?? 0) };
}

/** Distinct texts among these chunks with no cached extraction for the model yet. */
async function uncached(pool: Pool, chunks: Chunk[], model: string, promptVersion: number): Promise<{ texts: number; tokens: number }> {
  const hashes = new Map(chunks.map((c) => [c.content_hash, c.token_count]));
  const { rows } = await pool.query<{ content_hash: string }>("SELECT content_hash FROM kg_extractions WHERE model = $1 AND prompt_version = $2 AND content_hash = ANY($3::text[])", [
    model,
    promptVersion,
    [...hashes.keys()],
  ]);
  const have = new Set(rows.map((r) => r.content_hash));
  const left = [...hashes].filter(([h]) => !have.has(h));
  return { texts: left.length, tokens: left.reduce((n, [, t]) => n + t, 0) };
}

/** A sample spread over the sites in proportion, one chunk per distinct text, picked evenly through each site's list. */
function sample(chunks: Chunk[], size: number): Chunk[] {
  const distinct = [...new Map(chunks.map((c) => [c.content_hash, c])).values()];
  const out: Chunk[] = [];
  for (const site of new Set(distinct.map((c) => c.site))) {
    const of = distinct.filter((c) => c.site === site);
    const take = Math.max(1, Math.round((size * of.length) / distinct.length));
    for (let i = 0; i < take; i++) out.push(of[Math.floor((i * of.length) / take)]!);
  }
  return out;
}

async function stats(pool: Pool): Promise<void> {
  const q = async (sql: string) => (await pool.query(sql)).rows;
  console.log("nodes", await q("SELECT type, count(*) FROM kg_node GROUP BY 1 ORDER BY 1"));
  console.log("edges", await q("SELECT type, count(*) FROM kg_edge GROUP BY 1 ORDER BY 1"));
  console.log("evidence", await q("SELECT method, count(*), count(DISTINCT chunk_id) AS chunks FROM kg_evidence GROUP BY 1"));
  console.log("rejections", await q("SELECT regexp_replace(reason, '\"[^\"]*\"', '\"…\"', 'g') AS reason, count(*) FROM kg_rejections GROUP BY 1 ORDER BY 2 DESC LIMIT 15"));
  console.log("merges", await q("SELECT type, rule, certain, count(*) FROM kg_merges GROUP BY 1, 2, 3 ORDER BY 1, 2"));
  console.log("cost", await q("SELECT purpose, model, count(*) AS calls, sum(cost_usd) AS usd FROM model_calls WHERE purpose IN ('extract', 'extract-batch', 'extract-batch-pilot', 'ask-graph', 'judge') GROUP BY 1, 2"));
}

/** Every merge with the nodes' names and one supporting sentence: loose ones first (the hand check), then certain ones. */
async function merges(pool: Pool, out: string): Promise<void> {
  const { rows } = await pool.query<{ type: string; from_key: string; to_key: string; rule: string; certain: boolean; detail: string; name: string | null; title: string | null; span: string | null; url: string | null }>(
    `SELECT m.type, m.from_key, m.to_key, m.rule, m.certain, m.detail, n.name, n.props->>'title' AS title,
            -- the sentence that names the old code ("CPSC 223"), and the page it is on
            old.span, old.url
       FROM kg_merges m LEFT JOIN kg_node n ON n.type = m.type AND n.key = m.to_key
       LEFT JOIN LATERAL (
         SELECT v.span, v.source_url AS url FROM kg_evidence v
          WHERE v.span ~ ('\\m' || regexp_replace(split_part(m.from_key, ':', 2), '^([A-Z&]+)([0-9]+)$', '\\1 ?\\2') || '(?![0-9])')
          ORDER BY v.id LIMIT 1) old ON true
      ORDER BY m.certain, m.rule, m.from_key`,
  );
  writeFileSync(out, JSON.stringify(rows, null, 2));
  log.info("merges written", { out, merges: rows.length, loose: rows.filter((r) => !r.certain).length });
}

/** The thinking test (see the header): the sample with the lowest thinking, against the cached run. */
async function thinkingTest(pool: Pool, picked: Chunk[], out: string, maxUsd: number, thinking: ExtractThinking): Promise<void> {
  const settings = modelSettings();
  const promptVersion = settings.GEMINI_EXTRACT_PROMPT;
  const chat = createExtractModel(settings);
  const rows: Record<string, unknown>[] = [];
  let spentUsd = 0;
  for (const c of picked) {
    if (spentUsd >= maxUsd) {
      log.warn("thinking test stopped at the spending cap", { spentUsd: spentUsd.toFixed(4), maxUsd });
      break;
    }
    const loaded = await loadChunkContext(pool, c.id);
    if (!loaded) continue;
    const before = await pool.query<{ facts: number; rejected: number }>(
      "SELECT jsonb_array_length(result) AS facts, rejected FROM kg_extractions WHERE content_hash = $1 AND model = $2 AND prompt_version = $3",
      [c.content_hash, chat.model, promptVersion],
    );
    const beforeReasons = await pool.query<{ reason: string }>("SELECT reason FROM kg_rejections WHERE content_hash = $1 AND model = $2 ORDER BY id", [c.content_hash, chat.model]);
    const { text, usage } = await chat.generate(extractRequest(loaded.ctx, thinking, promptVersion));
    await recordUsage(pool, "extract-thinking-test", usage);
    spentUsd += usage.costUsd;
    const { facts, rejected } = validateExtraction(text, loaded.ctx);
    const programRequires = facts.filter((f) => f.kind === "edge" && f.type === "PROGRAM_REQUIRES");
    const row = {
      chunkId: c.id,
      site: c.site,
      thinking,
      model: chat.model,
      promptVersion,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      thoughtTokens: usage.thoughtTokens ?? 0,
      costUsd: usage.costUsd,
      facts: facts.length,
      programRequires: programRequires.length,
      programRequiresElective: programRequires.filter((f) => f.kind === "edge" && f.props.kind === "elective").length,
      rejected: rejected.length,
      jsonFailure: rejected.some((r) => r.reason.startsWith("the reply is not a JSON")),
      reasons: rejected.map((r) => r.reason),
      beforeFacts: before.rows[0]?.facts ?? null,
      beforeRejected: before.rows[0]?.rejected ?? null,
      beforeReasons: beforeReasons.rows.map((r) => r.reason),
    };
    log.info("thinking test call", { ...row, reasons: undefined, beforeReasons: undefined, costUsd: usage.costUsd.toFixed(6), ms: usage.durationMs });
    rows.push(row);
  }
  writeFileSync(out, JSON.stringify(rows, null, 2));
  const sum = (k: string) => rows.reduce((n, r) => n + Number(r[k] ?? 0), 0);
  log.info("thinking test done", {
    out,
    thinking,
    model: chat.model,
    promptVersion,
    calls: rows.length,
    costUsd: spentUsd.toFixed(4),
    avgInputTokens: Math.round(sum("inputTokens") / rows.length),
    avgOutputTokens: Math.round(sum("outputTokens") / rows.length),
    avgThoughtTokens: Math.round(sum("thoughtTokens") / rows.length),
    facts: sum("facts"),
    programRequires: sum("programRequires"),
    programRequiresElective: sum("programRequiresElective"),
    beforeFacts: sum("beforeFacts"),
    rejected: sum("rejected"),
    beforeRejected: sum("beforeRejected"),
    jsonFailures: rows.filter((r) => r.jsonFailure).length,
  });
}


// ---- The Batch API (graph/batch.ts) ----

const BATCH_DIR = "logs/batch";
const CALIBRATION = `${BATCH_DIR}/calibration.json`;
/** The Tier 1 limit for Flash-Lite models, read Dec 8, 2026 (aistudio.google.com/docs/rate-limits): 10,000,000 batch enqueued tokens. */
const ENQUEUED_TOKEN_LIMIT = 10_000_000;

interface Calibration {
  model: string;
  promptVersion: number;
  /** Real input tokens = overhead + perToken x chunks.token_count (least squares on the sample). */
  overhead: number;
  perToken: number;
  sample: number;
  at: string;
}

function loadCalibration(): Calibration | null {
  return existsSync(CALIBRATION) ? (JSON.parse(readFileSync(CALIBRATION, "utf8")) as Calibration) : null;
}

const estTokens = (cal: Calibration | null, tokenCount: number) => Math.round(cal ? cal.overhead + cal.perToken * tokenCount : 700 + tokenCount);

/** One chunk per distinct text among these, with no cached extraction and in no live job. */
async function textsLeft(pool: Pool, chunks: Chunk[], model: string, promptVersion: number): Promise<Chunk[]> {
  const taken = await takenHashes(pool, model, promptVersion);
  return [...new Map(chunks.filter((c) => !taken.has(c.content_hash)).map((c) => [c.content_hash, c])).values()];
}

async function batchPlan(pool: Pool, all: Chunk[], countSample: number, maxJobTokens: number): Promise<void> {
  const settings = modelSettings();
  const batch = createExtractBatchModel(settings);
  const promptVersion = settings.GEMINI_EXTRACT_PROMPT;
  const left = await textsLeft(pool, all, batch.model, promptVersion);
  log.info("batch plan: texts left", { model: batch.model, promptVersion, currentChunks: all.length, distinctTextsLeft: left.length, estTokenCount: left.reduce((n, c) => n + c.token_count, 0) });
  // Calibrate: the model's own count on an even sample, against our 4-characters estimate.
  const sorted = [...left].sort((a, b) => a.token_count - b.token_count);
  const picked = Array.from({ length: Math.min(countSample, sorted.length) }, (_, i) => sorted[Math.floor((i * sorted.length) / Math.min(countSample, sorted.length))]!);
  const points: { x: number; y: number }[] = [];
  for (const c of picked) {
    const loaded = await loadChunkContext(pool, c.id);
    if (!loaded) continue;
    const y = await batch.countTokens(extractRequest(loaded.ctx, settings.GEMINI_EXTRACT_THINKING, promptVersion));
    points.push({ x: c.token_count, y });
  }
  const n = points.length;
  const mx = points.reduce((a, p) => a + p.x, 0) / n;
  const my = points.reduce((a, p) => a + p.y, 0) / n;
  const perToken = points.reduce((a, p) => a + (p.x - mx) * (p.y - my), 0) / points.reduce((a, p) => a + (p.x - mx) ** 2, 0);
  const overhead = my - perToken * mx;
  const worst = Math.max(...points.map((p) => Math.abs(p.y - (overhead + perToken * p.x)) / p.y));
  const cal: Calibration = { model: batch.model, promptVersion, overhead: Math.round(overhead), perToken: Number(perToken.toFixed(4)), sample: n, at: new Date().toISOString() };
  mkdirSync(BATCH_DIR, { recursive: true });
  writeFileSync(CALIBRATION, JSON.stringify(cal, null, 2));
  log.info("batch plan: token calibration (countTokens)", { ...cal, meanReal: Math.round(my), meanEstimate: Math.round(mx), worstFitError: `${(worst * 100).toFixed(1)}%` });
  // The request file's size, built for real (not sent).
  let bytes = 0;
  for (const c of left) {
    const loaded = await loadChunkContext(pool, c.id);
    if (loaded) bytes += Buffer.byteLength(batch.requestFile([{ key: c.content_hash, request: extractRequest(loaded.ctx, settings.GEMINI_EXTRACT_THINKING, promptVersion) }]));
  }
  const texts: BatchText[] = left.map((c) => ({ contentHash: c.content_hash, chunkId: c.id, estInputTokens: estTokens(cal, c.token_count) }));
  const total = texts.reduce((a, t) => a + t.estInputTokens, 0);
  const jobs = splitIntoJobs(texts, maxJobTokens);
  log.info("batch plan", {
    texts: texts.length,
    realInputTokens: total,
    enqueuedTokenLimit: ENQUEUED_TOKEN_LIMIT,
    shareOfLimit: `${((100 * total) / ENQUEUED_TOKEN_LIMIT).toFixed(1)}%`,
    requestFileMB: (bytes / 1e6).toFixed(1),
    fileLimitGB: 2,
    maxJobTokens,
    jobs: jobs.map((j) => `${j.length} texts / ${j.reduce((a, t) => a + t.estInputTokens, 0)} tokens`).join("; "),
  });
}

async function liveJobs(pool: Pool): Promise<JobRow[]> {
  return (await pool.query<JobRow>("SELECT * FROM kg_batch_jobs WHERE state IN ('building', 'uploaded', 'submitted', 'succeeded') ORDER BY id")).rows;
}

async function batchSpent(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ usd: string | null }>("SELECT sum(cost_usd) AS usd FROM model_calls WHERE purpose IN ('extract-batch', 'extract-batch-pilot')");
  return Number(rows[0]!.usd ?? 0);
}

/** Every model call ever recorded, plus spend known to be missing from model_calls (--unrecorded-usd): the project's spend as far as we know it. */
async function projectSpent(pool: Pool, unrecordedUsd: number): Promise<number> {
  const { rows } = await pool.query<{ usd: string | null }>("SELECT sum(cost_usd) AS usd FROM model_calls");
  return Number(rows[0]!.usd ?? 0) + unrecordedUsd;
}

async function batchSubmit(
  pool: Pool,
  all: Chunk[],
  o: { label: string; chunks?: string[]; all: boolean; maxJobTokens: number; maxEnqueued: number; maxUsd: number; rate: number; maxJobs: number; projectCap: number; margin: number; unrecordedUsd: number },
): Promise<void> {
  const settings = modelSettings();
  const batch = createExtractBatchModel(settings);
  const promptVersion = settings.GEMINI_EXTRACT_PROMPT;
  const cal = loadCalibration();
  if (!cal || cal.model !== batch.model || cal.promptVersion !== promptVersion) log.warn("no token calibration for this model and prompt: estimating 700 + token_count a text (run batch-plan first)");
  let picked: (BatchText & { mode: ItemMode })[];
  if (o.chunks) {
    const byId = new Map(all.map((c) => [c.id, c]));
    const taken = await takenHashes(pool, batch.model, promptVersion);
    const { rows: cachedRows } = await pool.query<{ h: string }>("SELECT content_hash AS h FROM kg_extractions WHERE model = $1 AND prompt_version = $2", [batch.model, promptVersion]);
    const cached = new Set(cachedRows.map((r) => r.h));
    const seen = new Set<string>();
    picked = [];
    for (const id of o.chunks) {
      const c = byId.get(id);
      if (!c) throw new Error(`chunk ${id} is not a current setting-1 chunk`);
      if (seen.has(c.content_hash)) continue;
      seen.add(c.content_hash);
      const mode: ItemMode = cached.has(c.content_hash) ? "compare" : "ingest";
      if (mode === "ingest" && taken.has(c.content_hash)) throw new Error(`chunk ${id}'s text is already in a live batch job`);
      picked.push({ contentHash: c.content_hash, chunkId: c.id, estInputTokens: estTokens(cal, c.token_count), mode });
    }
  } else if (o.all) {
    picked = (await textsLeft(pool, all, batch.model, promptVersion)).map((c) => ({ contentHash: c.content_hash, chunkId: c.id, estInputTokens: estTokens(cal, c.token_count), mode: "ingest" as const }));
  } else throw new Error("batch-submit needs --chunks or --all");
  const groups = splitIntoJobs(picked, o.maxJobTokens).slice(0, o.maxJobs) as (BatchText & { mode: ItemMode })[][];
  const spentSoFar = await batchSpent(pool);
  // The Google project's spend cap (Jihad, Dec 8: $20): what is left of it after everything spent so far
  // and a margin for the evals must also cover the batch. A batch can run past a project cap (Google's
  // billing page: billing lags about 10 minutes), so this check before sending is the real guard.
  const project = await projectSpent(pool, o.unrecordedUsd);
  const headroom = o.projectCap - project - o.margin;
  const maxUsd = Math.min(o.maxUsd, spentSoFar + headroom);
  log.info("batch submit: spending gate", { batchCapUsd: o.maxUsd, projectCapUsd: o.projectCap, projectSpentUsd: project.toFixed(4), evalMarginUsd: o.margin, headroomUsd: headroom.toFixed(4), batchSpentUsd: spentSoFar.toFixed(4), effectiveBatchCapUsd: maxUsd.toFixed(4) });
  const live = await liveJobs(pool);
  let inflightUsd = live.reduce((a, j) => a + Number(j.projected_usd), 0);
  let inflightTokens = live.reduce((a, j) => a + Number(j.est_input_tokens), 0);
  log.info("batch submit: plan", { label: o.label, model: batch.model, promptVersion, texts: picked.length, compare: picked.filter((p) => p.mode === "compare").length, jobs: groups.length, spentSoFarUsd: spentSoFar.toFixed(4), inflightUsd: inflightUsd.toFixed(4), inflightTokens, maxUsd: o.maxUsd, maxEnqueued: o.maxEnqueued, ratePerText: o.rate });
  for (const [i, group] of groups.entries()) {
    const displayName = groups.length === 1 && o.chunks ? o.label : `${o.label}-${i + 1}`;
    const projected = group.length * o.rate;
    const tokens = group.reduce((a, t) => a + t.estInputTokens, 0);
    const existing = (await pool.query<JobRow>("SELECT * FROM kg_batch_jobs WHERE display_name = $1", [displayName])).rows[0];
    if (!existing && spentSoFar + inflightUsd + projected > maxUsd) {
      log.warn("batch submit stopped at the spending cap: job not sent", { displayName, spentSoFarUsd: spentSoFar.toFixed(4), inflightUsd: inflightUsd.toFixed(4), projectedUsd: projected.toFixed(4), maxUsd: maxUsd.toFixed(4), gapUsd: (spentSoFar + inflightUsd + projected - maxUsd).toFixed(4) });
      break;
    }
    if (!existing && inflightTokens + tokens > o.maxEnqueued) {
      log.warn("batch submit stopped at the enqueued-token cap: job not sent (send it after the jobs in flight finish)", { displayName, inflightTokens, tokens, maxEnqueued: o.maxEnqueued });
      break;
    }
    const job = await submitJob(pool, batch, { displayName, texts: group, promptVersion, thinking: settings.GEMINI_EXTRACT_THINKING, projectedUsd: projected, dir: BATCH_DIR });
    if (!existing) {
      inflightUsd += projected;
      inflightTokens += tokens;
    }
    log.info("batch submit: job sent", { displayName, jobId: job.id, state: job.state, name: job.batch_name, texts: group.length, tokens, projectedUsd: projected.toFixed(4) });
  }
}

async function batchPoll(pool: Pool, intervalMin: number, once: boolean, timeoutMs: number): Promise<void> {
  const settings = modelSettings();
  const batch = createExtractBatchModel(settings);
  const startedAt = Date.now();
  for (;;) {
    const jobs = await liveJobs(pool);
    if (jobs.length === 0) {
      log.info("batch poll: no live jobs");
      return;
    }
    for (const job of jobs) {
      try {
        const r = await pollJob(pool, batch, job, settings.GEMINI_EXTRACT_THINKING, BATCH_DIR);
        log.info("batch poll: job", { job: job.display_name, state: r.state, ...(r.summary ? { ingested: r.summary.ingested, compared: r.summary.compared, failed: r.summary.failed, missing: r.summary.missing, costUsd: r.summary.costUsd.toFixed(4) } : {}) });
      } catch (error) {
        // A dropped connection or a server error: keep going, the next round tries again.
        log.error("batch poll: round failed for a job (will try again)", { job: job.display_name, error, stack: error instanceof Error ? error.stack : undefined });
      }
    }
    log.info("batch poll: spend so far", { batchUsd: (await batchSpent(pool)).toFixed(4), s: Math.round((Date.now() - startedAt) / 1000) });
    if (once) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`batch poll gave up after ${timeoutMs / 60000} min; the jobs keep running at Google, poll again`);
    await new Promise((r) => setTimeout(r, intervalMin * 60_000));
  }
}

async function batchStatus(pool: Pool): Promise<void> {
  console.log(
    (
      await pool.query(
        `SELECT j.id, j.display_name, j.state, j.provider_state, j.batch_name, j.requests, j.est_input_tokens, round(j.projected_usd, 4) AS projected_usd,
                count(*) FILTER (WHERE i.state = 'pending') AS pending, count(*) FILTER (WHERE i.state IN ('ingested', 'compared')) AS done,
                count(*) FILTER (WHERE i.state = 'failed') AS failed, round(sum(i.cost_usd), 4) AS cost_usd
           FROM kg_batch_jobs j LEFT JOIN kg_batch_items i ON i.job_id = j.id GROUP BY j.id ORDER BY j.id`,
      )
    ).rows,
  );
  console.log("batch spend", (await batchSpent(pool)).toFixed(4));
}

/** The pilot's comparison: each compare item against the synchronous cache of the same text. */
async function batchCompare(pool: Pool, label: string, out: string): Promise<void> {
  const { rows } = await pool.query<{ chunk_id: string; site: string; result: Fact[]; rejected: number; reasons: string[]; json_failure: boolean; input_tokens: number; output_tokens: number; cost_usd: string; sync: Fact[]; sync_rejected: number }>(
    `SELECT i.chunk_id, v.site, i.result, i.rejected, i.reasons, i.json_failure, i.input_tokens, i.output_tokens, i.cost_usd, k.result AS sync, k.rejected AS sync_rejected
       FROM kg_batch_items i JOIN kg_batch_jobs j ON j.id = i.job_id
       JOIN chunks c ON c.id = i.chunk_id JOIN versions v ON v.id = c.version_id
       LEFT JOIN kg_extractions k ON k.content_hash = i.content_hash AND k.model = j.model AND k.prompt_version = j.prompt_version
      WHERE j.display_name = $1 AND i.mode = 'compare' AND i.state = 'compared' ORDER BY i.chunk_id::bigint`,
    [label],
  );
  const pr = (facts: Fact[]) => facts.filter((f) => f.kind === "edge" && f.type === "PROGRAM_REQUIRES").length;
  const llm = (facts: Fact[]) => facts.length;
  const lines = rows.map((r) => ({
    chunkId: r.chunk_id,
    site: r.site,
    batchFacts: llm(r.result),
    syncFacts: llm(r.sync ?? []),
    batchProgramRequires: pr(r.result),
    syncProgramRequires: pr(r.sync ?? []),
    batchRejected: r.rejected,
    syncRejected: r.sync_rejected,
    jsonFailure: r.json_failure,
    reasons: r.reasons,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    costUsd: Number(r.cost_usd),
  }));
  writeFileSync(out, JSON.stringify(lines, null, 2));
  const s = (k: keyof (typeof lines)[number]) => lines.reduce((a, l) => a + Number(l[k]), 0);
  log.info("batch compare", {
    label,
    out,
    items: lines.length,
    batchFacts: s("batchFacts"),
    syncFacts: s("syncFacts"),
    batchProgramRequires: s("batchProgramRequires"),
    syncProgramRequires: s("syncProgramRequires"),
    batchRejected: s("batchRejected"),
    syncRejected: s("syncRejected"),
    jsonFailures: lines.filter((l) => l.jsonFailure).length,
    costUsd: s("costUsd").toFixed(4),
    avgInputTokens: Math.round(s("inputTokens") / Math.max(1, lines.length)),
    avgOutputTokens: Math.round(s("outputTokens") / Math.max(1, lines.length)),
  });
}

/**
 * Asks the stored JSON failures again (ADR-027): at most --limit texts (all with --all),
 * synchronously in this process (never on the shared model queue), the same model and
 * prompt as the cache, stopping at --max-usd. Each re-ask is recorded in kg_reasks.
 */
async function reaskFailures(pool: Pool, limit: number | undefined, maxUsd: number, out: string, from: "batch" | "all"): Promise<void> {
  const settings = modelSettings();
  const promptVersion = settings.GEMINI_EXTRACT_PROMPT;
  const chat = createExtractModel(settings);
  const failures = await jsonFailures(pool, chat.model, promptVersion, from);
  const picked = limit === undefined ? failures : failures.slice(0, limit);
  log.info("re-ask: start", { model: chat.model, promptVersion, from, storedJsonFailures: failures.length, asking: picked.length, maxUsd });
  const results: ReaskResult[] = [];
  let spentUsd = 0;
  for (const f of picked) {
    if (spentUsd >= maxUsd) {
      log.warn("re-ask stopped at the spending cap", { spentUsd: spentUsd.toFixed(4), maxUsd });
      break;
    }
    const r = await reaskJsonFailure(pool, chat, f, promptVersion);
    spentUsd += r.costUsd;
    results.push(r);
  }
  const prior = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as ReaskResult[]) : [];
  writeFileSync(out, JSON.stringify([...prior, ...results], null, 2));
  const asked = results.filter((r) => r.outcome === "reasked");
  log.info("re-ask: done", {
    out,
    asked: asked.length,
    refused: results.length - asked.length,
    nowValidJson: asked.filter((r) => r.jsonOk).length,
    stillBadJson: asked.filter((r) => !r.jsonOk).length,
    facts: asked.reduce((a, r) => a + (r.facts ?? 0), 0),
    rejected: asked.reduce((a, r) => a + (r.rejected ?? 0), 0),
    costUsd: spentUsd.toFixed(4),
    left: failures.length - asked.length,
  });
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      sample: { type: "string", default: "30" },
      sites: { type: "string", default: INDEXED_SITES.join(",") },
      subset: { type: "string" },
      limit: { type: "string" },
      wait: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      remove: { type: "boolean", default: false },
      out: { type: "string", default: "logs/merges.json" },
      "timeout-min": { type: "string", default: "120" },
      "max-usd": { type: "string", default: "0.15" },
      thinking: { type: "string", default: "lowest" },
      chunks: { type: "string" },
      label: { type: "string" },
      // reask-json-failures: batch (the Batch API's failures, by default) or all.
      from: { type: "string", default: "batch" },
      all: { type: "boolean", default: false },
      once: { type: "boolean", default: false },
      "count-sample": { type: "string", default: "100" },
      "max-job-tokens": { type: "string", default: "2500000" },
      "max-enqueued": { type: "string", default: "7000000" },
      // The pilot's subset rate: $0.00359 a text at the normal price (today's eval subset), halved.
      rate: { type: "string", default: "0.001795" },
      "max-jobs": { type: "string", default: "100" },
      "interval-min": { type: "string", default: "10" },
      concurrency: { type: "string", default: "4" },
      // The Google project's spend cap (Jihad, Dec 8: $20) and the margin kept for the evals.
      "project-cap": { type: "string", default: "20" },
      margin: { type: "string", default: "1.5" },
      // Spend not in model_calls (Dec 8: 17 judge calls on another session's worker, $0.0143).
      "unrecorded-usd": { type: "string", default: "0.0143" },
    },
  });
  const command = positionals[0] ?? "stats";
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);
  const pool = createPool(config.DATABASE_URL);
  await runMigrations(pool);
  const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const queue = createModelQueue(connection);
  const sites = values.sites.split(",").map((s) => s.trim());
  // The extractor's model (GEMINI_EXTRACT_MODEL, else the chat model): the cache and the prices are per model.
  const chatModel = extractModelName(modelSettings());
  const promptVersion = modelSettings().GEMINI_EXTRACT_PROMPT;
  const timeoutMs = Number(values["timeout-min"]) * 60_000;
  try {
    if (command === "stats") return await stats(pool);
    if (command === "merges") return await merges(pool, values.out);
    if (command === "batch-status") return await batchStatus(pool);
    if (command === "reextract-pending") {
      const settings = modelSettings();
      const summary = await reextractPending(pool, {
        model: chatModel,
        promptVersion,
        thinking: settings.GEMINI_EXTRACT_THINKING,
        batch: values["dry-run"] ? null : createExtractBatchModel(settings),
        label: values.label ?? `pending-${new Date().toISOString().replace(/[:.]/g, "-")}`,
        ratePerText: PENDING_RATE_PER_TEXT,
        maxUsd: Number(values["max-usd"]),
        dir: BATCH_DIR,
      });
      console.log(JSON.stringify(summary, null, 2));
      if (summary.job) console.log("Sent. When it has finished: npm run graph -- batch-poll, then npm run graph -- reextract-pending again to write the answers into the graph.");
      return;
    }
    if (command === "close-match") {
      if (values.remove) {
        console.log(JSON.stringify(await removeAdmitted(pool, { model: chatModel, promptVersion }), null, 2));
        return;
      }
      if (values.apply && spanMatchMode(process.env.GRAPH_SPAN_MATCH) !== "close") throw new Error("close-match --apply writes the admitted facts into the graph only with GRAPH_SPAN_MATCH=close: set it, and run the workers with it too");
      console.log(JSON.stringify(await recheckRejections(pool, { model: chatModel, promptVersion, apply: values.apply }), null, 2));
      return;
    }
    if (command === "link-edges") {
      console.log(JSON.stringify(values.remove ? await removeLinkEdges(pool) : await buildLinkEdges(pool, sites), null, 2));
      return;
    }
    if (command === "change-rate") {
      const rates = await crawlChangeRates(connection, Number(values.limit ?? 50));
      console.table(rates);
      return;
    }
    if (command === "reask-json-failures") {
      const out = values.out === "logs/merges.json" ? "logs/reask-json-failures.json" : values.out;
      return await reaskFailures(pool, values.all ? undefined : Number(values.limit ?? 5), Number(values["max-usd"]), out, values.from === "all" ? "all" : "batch");
    }
    if (command === "batch-poll") return await batchPoll(pool, Number(values["interval-min"]), values.once, timeoutMs);
    if (command === "batch-write") {
      await writeCachedChunks(pool, chatModel, promptVersion, Number(values.concurrency), values.limit ? Number(values.limit) : undefined);
      return;
    }
    if (command === "batch-compare") {
      if (!values.label) throw new Error("batch-compare needs --label");
      return await batchCompare(pool, values.label, values.out);
    }

    const all = values.subset === "eval" ? await evalSubset(pool, sites) : await currentChunks(pool, sites);
    if (command === "batch-plan") return await batchPlan(pool, all, Number(values["count-sample"]), Number(values["max-job-tokens"]));
    if (command === "batch-submit") {
      if (!values.label) throw new Error("batch-submit needs --label");
      return await batchSubmit(pool, all, {
        label: values.label,
        ...(values.chunks ? { chunks: values.chunks.split(",").map((x) => x.trim()) } : {}),
        all: values.all,
        maxJobTokens: Number(values["max-job-tokens"]),
        maxEnqueued: Number(values["max-enqueued"]),
        maxUsd: Number(values["max-usd"]),
        rate: Number(values.rate),
        maxJobs: Number(values["max-jobs"]),
        projectCap: Number(values["project-cap"]),
        margin: Number(values.margin),
        unrecordedUsd: Number(values["unrecorded-usd"]),
      });
    }
    if (command === "thinking-test") {
      if (values.thinking !== "lowest" && values.thinking !== "default") throw new Error(`--thinking is lowest or default, not "${values.thinking}"`);
      const ids = values.chunks?.split(",").map((s) => s.trim());
      const picked = ids ? [...new Map(all.filter((c) => ids.includes(c.id)).map((c) => [c.content_hash, c])).values()] : sample(all, Number(values.sample));
      if (ids) log.info("thinking test on chosen chunks", { asked: ids.length, distinctTexts: picked.length, ids: picked.map((c) => c.id).join(",") });
      return await thinkingTest(pool, picked, values.out, Number(values["max-usd"]), values.thinking);
    }
    if (command === "estimate") {
      const before = await uncached(pool, all, chatModel, promptVersion);
      const picked = sample(all, Number(values.sample));
      const since = new Date();
      log.info("estimate: extracting a sample for real", { sample: picked.length, sites: sites.join(","), chunks: all.length, distinctTextsToExtract: before.texts, tokens: before.tokens });
      await enqueueExtractJobs(queue, picked.map((c) => c.id));
      await waitForQueue(queue, "sample", timeoutMs);
      const used = await spent(pool, since);
      const perCall = used.calls > 0 ? used.cost / used.calls : 0;
      const left = await uncached(pool, all, chatModel, promptVersion);
      const estimate = perCall * left.texts;
      const price = PRICES_PER_MILLION[chatModel];
      log.info("extraction estimate", {
        model: chatModel,
        sampleCalls: used.calls,
        sampleCostUsd: used.cost.toFixed(4),
        avgInputTokens: used.calls ? Math.round(used.input / used.calls) : 0,
        avgOutputTokens: used.calls ? Math.round(used.output / used.calls) : 0,
        perCallUsd: perCall.toFixed(6),
        textsLeft: left.texts,
        estimateUsd: estimate.toFixed(2),
        priceIn: price?.input,
        priceOut: price?.output,
      });
      return;
    }
    if (command === "extract") {
      const chosen = values.limit ? all.slice(0, Number(values.limit)) : all;
      const before = await uncached(pool, chosen, chatModel, promptVersion);
      const since = new Date();
      const added = await enqueueExtractJobs(queue, chosen.map((c) => c.id));
      log.info("extraction queued", { model: chatModel, promptVersion, jobs: added, sites: sites.join(","), subset: values.subset ?? "all", distinctTextsToExtract: before.texts });
      if (values.wait) {
        await waitForQueue(queue, "extract", timeoutMs);
        const used = await spent(pool, since);
        log.info("extraction done", { calls: used.calls, costUsd: used.cost.toFixed(4), inputTokens: used.input, outputTokens: used.output, s: Math.round((Date.now() - since.getTime()) / 1000) });
      }
      return;
    }
    throw new Error(`unknown command "${command}" (estimate, extract, stats, merges, thinking-test, batch-plan, batch-submit, batch-poll, batch-write, batch-compare, batch-status, reask-json-failures, reextract-pending, change-rate, close-match, link-edges)`);
  } finally {
    await queue.close();
    connection.disconnect();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  log.error("graph command failed", { error, stack: error instanceof Error ? error.stack : undefined });
  process.exitCode = 1;
});
