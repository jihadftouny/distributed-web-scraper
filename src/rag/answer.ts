import type { Subgraph } from "../graph/retrieve.js";
import type { ChatModel, EmbeddingModel } from "../models/types.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import type { ChunkSetting } from "./chunk.js";
import { recordUsage } from "./indexer.js";
import { ANSWER_SYSTEM, answerPrompt, type PromptSource } from "./prompts.js";
import { INDEXED_SITES } from "./current.js";
import { embedQuestion, type RetrievedChunk, searchWithVector } from "./retrieve.js";
import { rerank, type RerankSettings, rerankSettings } from "./rerank.js";
import { namedSites } from "./scope.js";

const log = createLogger("answer");

/**
 * Cited answers (the brief, Part A.5 and A.6):
 *   1. hybrid retrieval finds the chunks (k of them);
 *   2. with no site filter, each site with no chunk in the top k is searched
 *      on its own (the same question vector) and its best two chunks are
 *      added, so a question about two universities sees both (multi-source);
 *   3. the LLM answers from those chunks only, as JSON, citing [n];
 *   4. the citations are checked: a number that isn't one of the sources is
 *      removed (from the list and from the text), and a snippet not found in
 *      its source is replaced by that source's opening words;
 *   5. a refusal, or an answer left with no valid citation, becomes the
 *      refusal message: nothing is said without a source behind it.
 */

export const REFUSAL = "The sources I found don't contain the answer to this question.";
/** Sites guaranteed a place when a question isn't filtered to one (step 2). */
const PER_SITE = 2;

export interface Citation {
  n: number;
  url: string;
  title: string;
  snippet: string;
  /** False when the model's snippet wasn't in the source and was replaced (step 4). */
  snippetVerified: boolean;
  chunkId: string;
}

export interface Answer {
  question: string;
  answer: string;
  refused: boolean;
  citations: Citation[];
  /** Citations the model gave that pointed at no source (removed). */
  removedCitations: number[];
  sources: RetrievedChunk[];
  costUsd: number;
  /** Bonus 1 (RERANK=gemini): the re-ranking call's cost, included in costUsd. Absent when re-ranking is off. */
  rerankCostUsd?: number;
  durationMs: number;
  /** rag, or graph (Part C). */
  mode?: "rag" | "graph";
  /** Graph mode: the facts given to the model, and the subgraph they came from (the brief: the API returns the subgraph it used). */
  facts?: string[];
  subgraph?: Subgraph;
}

export interface AskParams {
  question: string;
  site?: string;
  setting: ChunkSetting;
  k: number;
  /** The sites a question with no site filter covers (default: the three indexed sites). */
  sites?: readonly string[];
}

/** Sites with no chunk in the top k: each gets its own search (step 2). */
export function missingSites(top: RetrievedChunk[], sites: readonly string[] = INDEXED_SITES): string[] {
  const present = new Set(top.map((c) => c.site));
  return sites.filter((s) => !present.has(s));
}

/**
 * Step 2 (pure): the top k, plus the best PER_SITE of each missing site,
 * found by searching that site alone. Searching them alone matters: Yale has
 * about 3,000 current documents to Stanford's 107, so in an unfiltered search
 * Yale's chunks fill both candidate lists and Stanford's never appear.
 */
export function withEverySite(top: RetrievedChunk[], perSite: RetrievedChunk[][]): RetrievedChunk[] {
  const seen = new Set(top.map((c) => c.contentHash));
  const extra = perSite.flatMap((list) => list.filter((c) => !seen.has(c.contentHash)).slice(0, PER_SITE));
  return [...top, ...extra];
}

const squash = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/** Steps 4 and 5 (pure): the model's raw reply, checked against the sources it was given. */
export function checkAnswer(raw: string, sources: PromptSource[], chunkIds: string[]): Pick<Answer, "answer" | "refused" | "citations" | "removedCitations"> {
  const refusal = (removed: number[] = []) => ({ answer: REFUSAL, refused: true, citations: [], removedCitations: removed });
  let parsed: { refused?: unknown; answer?: unknown; citations?: unknown };
  try {
    parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, "")) as typeof parsed;
  } catch {
    log.warn("the model's reply is not JSON: treated as a refusal", { reply: raw.slice(0, 200) });
    return refusal();
  }
  if (parsed.refused === true || typeof parsed.answer !== "string" || parsed.answer.trim() === "") return refusal();

  const valid = new Set(sources.map((s) => s.n));
  const removed = new Set<number>();
  // Numbers cited in the text.
  let text = parsed.answer.replace(/\[(\d+)\]/g, (all, n: string) => {
    if (valid.has(Number(n))) return all;
    removed.add(Number(n));
    return "";
  });
  text = text.replace(/\s+([.,;:])/g, "$1").replace(/ {2,}/g, " ").trim();
  const listed = Array.isArray(parsed.citations) ? (parsed.citations as { source?: unknown; snippet?: unknown }[]) : [];
  const citations: Citation[] = [];
  const citedInText = new Set([...text.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
  for (const n of [...citedInText].sort((a, b) => a - b)) {
    const source = sources.find((s) => s.n === n)!;
    const given = listed.find((c) => Number(c.source) === n);
    const snippet = typeof given?.snippet === "string" ? given.snippet.trim() : "";
    const verified = snippet !== "" && squash(source.text).includes(squash(snippet));
    const body = source.text.split("\n\n").slice(1).join(" ") || source.text;
    citations.push({ n, url: source.url, title: source.title, snippet: verified ? snippet : `${body.slice(0, 160).trim()}...`, snippetVerified: verified, chunkId: chunkIds[n - 1]! });
  }
  for (const c of listed) if (!valid.has(Number(c.source))) removed.add(Number(c.source));
  if (citations.length === 0) {
    log.warn("an answer with no valid citation: refused instead", { removed: [...removed].join(",") });
    return refusal([...removed]);
  }
  return { answer: text, refused: false, citations, removedCitations: [...removed] };
}

/**
 * Which sites a question is searched in (pure; ADR-026, points 2 and 3):
 * a site filter given by the caller wins; otherwise a question that names
 * exactly one university is searched in that one only; a question naming
 * two or more gets a guaranteed place for each of them; one naming none,
 * a place for every indexed site.
 */
export function questionScope(question: string, site: string | undefined, sites: readonly string[] = INDEXED_SITES): { site?: string; sites: readonly string[]; reason: string } {
  if (site) return { site, sites: [site], reason: "site filter given" };
  const named = namedSites(question).filter((s) => sites.includes(s));
  if (named.length === 1) return { site: named[0], sites: named, reason: "the question names one university" };
  if (named.length > 1) return { sites: named, reason: "the question names several universities" };
  return { sites, reason: "no university named" };
}

/**
 * Hybrid retrieval for a question, scoped by questionScope() and with every
 * covered site given a place. With re-ranking on for this mode (bonus 1,
 * rag/rerank.ts; by default RAG only) and a chat model given, the search returns RERANK_CANDIDATES chunks and one
 * model call keeps the best k; the per-site places are added after it, as
 * before.
 */
export async function retrieveForQuestion(
  pool: Pool,
  embedder: EmbeddingModel,
  params: AskParams,
  chat?: ChatModel,
  mode: "rag" | "graph" = "rag",
  rerankWith: RerankSettings = rerankSettings(),
): Promise<{ chunks: RetrievedChunk[]; site?: string; vector: number[]; rerankCostUsd?: number }> {
  const embedStarted = Date.now();
  const vector = await embedQuestion(pool, embedder, params.question);
  const embedMs = Date.now() - embedStarted;
  const scope = questionScope(params.question, params.site, params.sites);
  if (!params.site) log.info("question scope", { site: scope.site ?? "all", sites: scope.sites.join(","), reason: scope.reason });
  const reranking = rerankWith.modes.includes(mode) && chat !== undefined;
  const searchK = reranking ? Math.max(rerankWith.candidates, params.k) : params.k;
  let top = await searchWithVector(pool, embedder.model, vector, { question: params.question, site: scope.site, setting: params.setting, k: searchK }, embedMs);
  let rerankCostUsd: number | undefined;
  if (reranking) {
    const ranked = await rerank(pool, chat, params.question, top, params.k, rerankWith);
    top = ranked.chunks;
    rerankCostUsd = ranked.costUsd;
  }
  let chunks = top;
  if (!scope.site) {
    const missing = missingSites(top, scope.sites);
    const perSite = await Promise.all(missing.map((site) => searchWithVector(pool, embedder.model, vector, { question: params.question, site, setting: params.setting, k: PER_SITE })));
    chunks = withEverySite(top, perSite);
    if (missing.length > 0) log.info("sites searched on their own", { missing: missing.join(","), added: chunks.length - top.length });
  }
  return { chunks, site: scope.site, vector, ...(rerankCostUsd !== undefined ? { rerankCostUsd } : {}) };
}

export async function answerQuestion(pool: Pool, embedder: EmbeddingModel, chat: ChatModel, params: AskParams): Promise<Answer> {
  const startedAt = Date.now();
  const { chunks, rerankCostUsd } = await retrieveForQuestion(pool, embedder, params, chat);
  const sources: PromptSource[] = chunks.map((c, i) => ({ n: i + 1, url: c.url, title: c.title, text: c.text }));
  let costUsd = 0;
  let checked: ReturnType<typeof checkAnswer>;
  if (sources.length === 0) {
    log.info("no chunk retrieved: refused without calling the model", { question: params.question });
    checked = { answer: REFUSAL, refused: true, citations: [], removedCitations: [] };
  } else {
    const { text, usage } = await chat.generate({ system: ANSWER_SYSTEM, prompt: answerPrompt(params.question, sources), json: true });
    await recordUsage(pool, "ask", usage);
    costUsd = usage.costUsd;
    checked = checkAnswer(
      text,
      sources,
      chunks.map((c) => c.chunkId),
    );
  }
  if (rerankCostUsd !== undefined) costUsd += rerankCostUsd;
  const answer: Answer = { question: params.question, ...checked, sources: chunks, costUsd, ...(rerankCostUsd !== undefined ? { rerankCostUsd } : {}), durationMs: Date.now() - startedAt, mode: "rag" };
  log.info("answered", {
    question: params.question,
    site: params.site ?? "all",
    setting: params.setting,
    sources: chunks.length,
    sites: [...new Set(chunks.map((c) => c.site))].join(","),
    refused: answer.refused,
    citations: answer.citations.length,
    removedCitations: answer.removedCitations.length,
    rerankCostUsd: rerankCostUsd === undefined ? "off" : rerankCostUsd.toFixed(6),
    costUsd: costUsd.toFixed(6),
    ms: answer.durationMs,
  });
  return answer;
}
