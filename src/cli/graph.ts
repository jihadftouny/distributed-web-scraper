import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { Redis } from "ioredis";

import { createExtractModel, extractModelName, modelSettings } from "../models/index.js";
import { PRICES_PER_MILLION } from "../models/pricing.js";
import { createModelQueue, enqueueExtractJobs, type ModelJobData } from "../queue/modelQueue.js";
import { CURRENT_VERSION_SQL, INDEXED_SITES } from "../rag/current.js";
import { loadConfig } from "../shared/config.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { createLogger, setLogLevel } from "../shared/logger.js";
import { codesIn } from "../graph/retrieve.js";
import { extractRequest, type ExtractThinking, GRAPH_SETTING, loadChunkContext } from "../graph/pipeline.js";
import { validateExtraction } from "../graph/extract.js";
import { recordUsage } from "../rag/indexer.js";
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
  console.log("cost", await q("SELECT purpose, model, count(*) AS calls, sum(cost_usd) AS usd FROM model_calls WHERE purpose IN ('extract', 'ask-graph', 'judge') GROUP BY 1, 2"));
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

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      sample: { type: "string", default: "30" },
      sites: { type: "string", default: INDEXED_SITES.join(",") },
      subset: { type: "string" },
      limit: { type: "string" },
      wait: { type: "boolean", default: false },
      out: { type: "string", default: "logs/merges.json" },
      "timeout-min": { type: "string", default: "120" },
      "max-usd": { type: "string", default: "0.15" },
      thinking: { type: "string", default: "lowest" },
      chunks: { type: "string" },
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

    const all = values.subset === "eval" ? await evalSubset(pool, sites) : await currentChunks(pool, sites);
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
    throw new Error(`unknown command "${command}" (estimate, extract, stats, merges, thinking-test)`);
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
