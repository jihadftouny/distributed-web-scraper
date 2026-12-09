import type { ChatModel, EmbeddingModel } from "../models/types.js";
import { type Answer, type AskParams, checkAnswer, questionScope, REFUSAL, retrieveForQuestion } from "../rag/answer.js";
import { recordUsage } from "../rag/indexer.js";
import type { RetrievedChunk } from "../rag/retrieve.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { GRAPH_ANSWER_SYSTEM, graphAnswerPrompt, type GraphPromptSource } from "./prompts.js";
import { linkedChunks, linkSettings } from "./links.js";
import { loadCatalog } from "./resolve.js";
import { factText, findSeeds, type GraphNode, type Subgraph, seedsFromChunks, traverse } from "./retrieve.js";

const log = createLogger("graph-answer");

/**
 * GraphRAG answers (the brief, Part C.6; the "graph" mode of POST /ask):
 *
 *   1. the usual hybrid retrieval runs too (rag/answer.ts), with the same
 *      university scope, keeping its best HYBRID_CHUNKS;
 *   2. the question's entities are found (codes, names); if it names none,
 *      the nodes behind the top retrieved chunks stand in;
 *   3. the graph is traversed from them (WITH RECURSIVE, graph/retrieve.ts);
 *   4. the model gets the facts, each pointing at the chunk that supports
 *      it, plus the chunks themselves (at most FACT_CHUNKS) and the hybrid
 *      ones, and answers with the same citation rules and checks;
 *   5. the answer carries the facts and the subgraph used.
 *
 * Placeholder (Jihad's open decision on the Part C page): the model gets
 * the graph facts AND the hybrid chunks, not the graph alone.
 */

export const FACT_CHUNKS = 8;
export const HYBRID_CHUNKS = 5;

/**
 * How many chunks reach the model, from the request's k (pure; decision C5's
 * sweep). The default k of 8 keeps FACT_CHUNKS and HYBRID_CHUNKS as they
 * are; another k scales both by the same ratio (k = 12: 12 fact chunks and
 * 8 hybrid ones).
 */
export function graphSourceBudget(k: number = FACT_CHUNKS): { factChunks: number; hybridChunks: number } {
  const factChunks = Math.max(1, Math.round(k));
  return { factChunks, hybridChunks: Math.max(1, Math.round((factChunks * HYBRID_CHUNKS) / FACT_CHUNKS)) };
}

/** The chunks behind the facts, in fact order, as sources. */
async function chunksFor(pool: Pool, chunkIds: string[]): Promise<RetrievedChunk[]> {
  if (chunkIds.length === 0) return [];
  const { rows } = await pool.query<{ chunk_id: string; site: string; document_key: string; version: number; url: string; title: string; heading_path: string[]; text: string; content_hash: string }>(
    `SELECT c.id AS chunk_id, v.site, v.document_key, v.version, v.url, v.title, c.heading_path, c.text, c.content_hash
       FROM chunks c JOIN versions v ON v.id = c.version_id WHERE c.id = ANY($1::bigint[])`,
    [chunkIds],
  );
  const byId = new Map(rows.map((r) => [r.chunk_id, r]));
  return chunkIds
    .map((id) => byId.get(id))
    .filter((r) => r !== undefined)
    .map((r) => ({ chunkId: r.chunk_id, site: r.site, documentKey: r.document_key, version: r.version, url: r.url, title: r.title, headingPath: r.heading_path, text: r.text, contentHash: r.content_hash, vectorRank: null, keywordRank: null, score: 0 }));
}

/** The facts and their sources for the prompt (pure): sources numbered from 1, facts citing them, then the hybrid chunks not already there. */
export function assemble(subgraph: Subgraph, factChunks: RetrievedChunk[], hybrid: RetrievedChunk[]): { facts: string[]; sources: RetrievedChunk[] } {
  const sources: RetrievedChunk[] = [];
  const seen = new Set<string>();
  const place = new Map<string, number>(); // chunk id → source number
  for (const c of [...factChunks, ...hybrid]) {
    if (seen.has(c.contentHash)) {
      const same = sources.find((s) => s.contentHash === c.contentHash)!;
      place.set(c.chunkId, place.get(same.chunkId)!);
      continue;
    }
    seen.add(c.contentHash);
    sources.push(c);
    place.set(c.chunkId, sources.length);
  }
  const nodes = new Map<string, GraphNode>(subgraph.nodes.map((n) => [n.id, n]));
  const facts = subgraph.edges.filter((e) => e.evidence && place.has(e.evidence.chunkId)).map((e) => `${factText(e, nodes)} [${place.get(e.evidence!.chunkId)}]`);
  return { facts, sources };
}

export async function answerWithGraph(pool: Pool, embedder: EmbeddingModel, chat: ChatModel, params: AskParams): Promise<Answer> {
  const startedAt = Date.now();
  const scope = questionScope(params.question, params.site, params.sites);
  const budget = graphSourceBudget(params.k);
  log.info("graph source budget", { k: params.k, factChunks: budget.factChunks, hybridChunks: budget.hybridChunks });
  // Bonus 1 (only with RERANK=gemini; the default re-ranks RAG mode only, ADR-035): the hybrid safety-net chunks are the ones re-ranked.
  const [{ chunks, rerankCostUsd, vector }, catalog] = await Promise.all([retrieveForQuestion(pool, embedder, { ...params, k: budget.hybridChunks }, chat, "graph"), loadCatalog(pool)]);
  let seeds = await findSeeds(pool, params.question, scope.sites, catalog);
  let seedsFrom = "the question";
  if (seeds.length === 0) {
    seeds = await seedsFromChunks(pool, chunks.slice(0, 3).map((c) => c.chunkId));
    seedsFrom = "the top retrieved chunks";
  }
  // The scope fix (Dec 9, 2026; ADR-026 point 3): the walk stays inside the question's sites, and a fact
  // chunk from another site is dropped as well (an edge's evidence is always on its own site's pages,
  // so this second check should never fire; it is logged if it does).
  const subgraph = await traverse(pool, seeds, scope.sites);
  const candidateIds = [...new Set(subgraph.edges.map((e) => e.evidence?.chunkId).filter((id): id is string => !!id))];
  const candidates = await chunksFor(pool, candidateIds);
  const inScope = candidates.filter((c) => scope.sites.includes(c.site));
  if (inScope.length < candidates.length) log.warn("fact chunks outside the question's sites dropped", { question: params.question, sites: scope.sites.join(","), dropped: candidates.length - inScope.length });
  const factChunks = inScope.slice(0, budget.factChunks);
  const factChunkIds = factChunks.map((c) => c.chunkId);
  const { facts, sources } = assemble(subgraph, factChunks, chunks);
  // Bonus 2 (LINK_EDGES=on, graph/links.ts): one LINKS_TO hop from the sources' pages, the closest chunk of each linked page.
  const links = linkSettings();
  if (links.on) {
    const seen = new Set(sources.map((s) => s.contentHash));
    for (const { chunk, fact } of await linkedChunks(pool, embedder.model, vector, sources, scope.sites, links.chunks)) {
      if (seen.has(chunk.contentHash)) continue;
      seen.add(chunk.contentHash);
      sources.push(chunk);
      facts.push(`${fact} [${sources.length}]`);
    }
  }
  const used = new Set(subgraph.edges.filter((e) => e.evidence && factChunkIds.includes(e.evidence.chunkId)).map((e) => e.id));
  const usedGraph: Subgraph = {
    seeds: subgraph.seeds,
    edges: subgraph.edges.filter((e) => used.has(e.id)),
    nodes: subgraph.nodes.filter((n) => subgraph.seeds.includes(n.id) || subgraph.edges.some((e) => used.has(e.id) && (e.src === n.id || e.dst === n.id))),
  };
  log.info("graph context", { question: params.question, seedsFrom, seeds: seeds.length, edges: subgraph.edges.length, facts: facts.length, factChunks: factChunkIds.length, sources: sources.length });

  let costUsd = 0;
  let checked: ReturnType<typeof checkAnswer>;
  if (sources.length === 0) {
    checked = { answer: REFUSAL, refused: true, citations: [], removedCitations: [] };
  } else {
    const promptSources: GraphPromptSource[] = sources.map((c, i) => ({ n: i + 1, url: c.url, title: c.title, text: c.text }));
    const { text, usage } = await chat.generate({ system: GRAPH_ANSWER_SYSTEM, prompt: graphAnswerPrompt(params.question, facts, promptSources), json: true });
    await recordUsage(pool, "ask-graph", usage);
    costUsd = usage.costUsd;
    checked = checkAnswer(
      text,
      promptSources,
      sources.map((c) => c.chunkId),
    );
  }
  if (rerankCostUsd !== undefined) costUsd += rerankCostUsd;
  const answer: Answer = { question: params.question, ...checked, sources, costUsd, ...(rerankCostUsd !== undefined ? { rerankCostUsd } : {}), durationMs: Date.now() - startedAt, mode: "graph", facts, subgraph: usedGraph };
  log.info("answered", { mode: "graph", question: params.question, refused: answer.refused, citations: answer.citations.length, facts: facts.length, rerankCostUsd: rerankCostUsd === undefined ? "off" : rerankCostUsd.toFixed(6), costUsd: costUsd.toFixed(6), ms: answer.durationMs });
  return answer;
}
