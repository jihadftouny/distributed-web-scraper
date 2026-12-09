import type { ChatModel } from "../models/types.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { recordUsage } from "./indexer.js";
import type { RetrievedChunk } from "./retrieve.js";

const log = createLogger("rerank");

/**
 * Bonus 1, re-ranking (Jihad, Dec 9, 2026: Gemini, not a local model; kept
 * only if it helps). Behind RERANK (off by default):
 *
 *   RERANK=gemini         hybrid search returns RERANK_CANDIDATES chunks
 *                         (default 20); one call to the answer model
 *                         (gemini-3.5-flash-lite, inside the same queued ask
 *                         job as the answer) orders them against the
 *                         question; the best k go on (RAG: 8; GraphRAG: the
 *                         5 hybrid safety-net chunks).
 *   RERANK=off (default)  today's behaviour: the hybrid top k as fused.
 *
 * Each passage is shown to the model cut to RERANK_PASSAGE_CHARS (default
 * 700) characters, to keep the extra call cheaper than the answer itself. The
 * call's cost is recorded (model_calls, purpose "rerank") and added to the
 * question's cost.
 */

export interface RerankSettings {
  on: boolean;
  candidates: number;
  passageChars: number;
}

/** RERANK, RERANK_CANDIDATES, RERANK_PASSAGE_CHARS (pure). */
export function rerankSettings(env: NodeJS.ProcessEnv = process.env): RerankSettings {
  const mode = (env.RERANK ?? "").trim().toLowerCase();
  if (mode !== "" && mode !== "off" && mode !== "gemini") throw new Error(`RERANK is off or gemini, not "${env.RERANK}"`);
  const candidates = Number(env.RERANK_CANDIDATES ?? "20");
  const passageChars = Number(env.RERANK_PASSAGE_CHARS ?? "700");
  if (!Number.isInteger(candidates) || candidates < 2) throw new Error(`RERANK_CANDIDATES must be a whole number above 1, not "${env.RERANK_CANDIDATES}"`);
  if (!Number.isInteger(passageChars) || passageChars < 100) throw new Error(`RERANK_PASSAGE_CHARS must be a whole number of at least 100, not "${env.RERANK_PASSAGE_CHARS}"`);
  return { on: mode === "gemini", candidates, passageChars };
}

export const RERANK_SYSTEM = `You rank passages from university course catalogs by how useful each one is for answering a question.

Rules:
1. Judge only whether the passage helps answer the question (it states the fact asked for, or a fact the answer needs). Do not answer the question.
2. Put the most useful passage first. Include every passage id exactly once.

Reply with one JSON object and nothing else:
{"order": [id, id, ...]}`;

/** The ranking prompt (pure): the passages, numbered from 1 and cut to maxChars, then the question. */
export function rerankPrompt(question: string, chunks: Pick<RetrievedChunk, "title" | "text">[], maxChars: number): string {
  const blocks = chunks.map((c, i) => {
    const text = c.text.length > maxChars ? `${c.text.slice(0, maxChars)}...` : c.text;
    return `[${i + 1}] ${c.title}\n${text}`;
  });
  return `Passages:\n\n${blocks.join("\n\n")}\n\n---\nQuestion: ${question}`;
}

/**
 * The model's order applied (pure): valid ids first in its order (each once),
 * then any passage it left out in the search's order; the first k kept. A
 * reply that can't be read keeps the search's order.
 */
export function applyOrder<T>(chunks: T[], reply: string, k: number): { kept: T[]; readable: boolean; listed: number } {
  let order: number[] = [];
  let readable = true;
  try {
    const parsed = JSON.parse(reply.replace(/^```(?:json)?\s*|\s*```$/g, "")) as { order?: unknown };
    if (!Array.isArray(parsed.order)) throw new Error("no order");
    order = parsed.order.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n >= 1 && n <= chunks.length);
  } catch {
    readable = false;
  }
  const seen = new Set<number>();
  const ids = [...order, ...chunks.map((_, i) => i + 1)].filter((n) => (seen.has(n) ? false : (seen.add(n), true)));
  return { kept: ids.slice(0, k).map((n) => chunks[n - 1]!), readable, listed: new Set(order).size };
}

/** One ranking call: the best k of the candidates, and its cost. Fewer than k + 1 candidates: no call. */
export async function rerank(pool: Pool, chat: ChatModel, question: string, candidates: RetrievedChunk[], k: number, settings: RerankSettings): Promise<{ chunks: RetrievedChunk[]; costUsd: number }> {
  if (candidates.length <= k) {
    log.info("rerank skipped: no more candidates than places", { candidates: candidates.length, k });
    return { chunks: candidates, costUsd: 0 };
  }
  const startedAt = Date.now();
  const { text, usage } = await chat.generate({ system: RERANK_SYSTEM, prompt: rerankPrompt(question, candidates, settings.passageChars), json: true });
  await recordUsage(pool, "rerank", usage);
  const { kept, readable, listed } = applyOrder(candidates, text, k);
  if (!readable) log.warn("rerank reply not readable: the search's order kept", { reply: text.slice(0, 200) });
  const before = candidates.slice(0, k).map((c) => c.chunkId);
  log.info("reranked", {
    question,
    model: chat.model,
    candidates: candidates.length,
    k,
    listed,
    readable,
    keptFromBeyondK: kept.filter((c) => !before.includes(c.chunkId)).length,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    costUsd: usage.costUsd.toFixed(6),
    ms: Date.now() - startedAt,
  });
  return { chunks: kept, costUsd: usage.costUsd };
}
