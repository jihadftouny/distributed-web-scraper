import type { ChatModel, EmbeddingModel } from "../models/types.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import type { ChunkSetting } from "./chunk.js";
import { recordUsage } from "./indexer.js";
import { ANSWER_SYSTEM, answerPrompt, type PromptSource } from "./prompts.js";
import { CANDIDATES, hybridSearch, type RetrievedChunk } from "./retrieve.js";

const log = createLogger("answer");

/**
 * Cited answers (the brief, Part A.5 and A.6):
 *   1. hybrid retrieval finds the chunks (k of them);
 *   2. with no site filter, a site that ranks in the candidates but not in
 *      the top k still gets its best two chunks in, so a question about two
 *      universities sees both (multi-source answers);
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
  durationMs: number;
}

export interface AskParams {
  question: string;
  site?: string;
  setting: ChunkSetting;
  k: number;
}

/** Step 2 (pure): the top k, plus the best PER_SITE of each site that has candidates but no place in it. */
export function withEverySite(candidates: RetrievedChunk[], k: number): RetrievedChunk[] {
  const top = candidates.slice(0, k);
  const present = new Set(top.map((c) => c.site));
  const extra: RetrievedChunk[] = [];
  for (const site of new Set(candidates.map((c) => c.site))) {
    if (present.has(site)) continue;
    extra.push(...candidates.filter((c) => c.site === site).slice(0, PER_SITE));
  }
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

export async function answerQuestion(pool: Pool, embedder: EmbeddingModel, chat: ChatModel, params: AskParams): Promise<Answer> {
  const startedAt = Date.now();
  const candidates = await hybridSearch(pool, embedder, { question: params.question, site: params.site, setting: params.setting, k: params.site ? params.k : CANDIDATES });
  const chunks = params.site ? candidates : withEverySite(candidates, params.k);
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
  const answer: Answer = { question: params.question, ...checked, sources: chunks, costUsd, durationMs: Date.now() - startedAt };
  log.info("answered", {
    question: params.question,
    site: params.site ?? "all",
    setting: params.setting,
    sources: chunks.length,
    sites: [...new Set(chunks.map((c) => c.site))].join(","),
    refused: answer.refused,
    citations: answer.citations.length,
    removedCitations: answer.removedCitations.length,
    costUsd: costUsd.toFixed(6),
    ms: answer.durationMs,
  });
  return answer;
}
