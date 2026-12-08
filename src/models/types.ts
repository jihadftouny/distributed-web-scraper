import type { FailureInfo } from "../crawler/backoff.js";

/**
 * The one interface every model call goes through (ADR-024). The rest of the
 * code asks for "an embedding model" and "a chat model", never for Gemini or
 * OpenAI by name; which provider answers is a setting (models/index.ts).
 */

/** Every embedding is this long, whatever the provider (ADR-024: under pgvector's 2,000 index limit). */
export const EMBEDDING_DIMENSIONS = 1536;

/** What a call cost, for the cost report (the model_calls table). */
export interface ModelUsage {
  provider: string;
  model: string;
  kind: "embed" | "generate";
  items: number;
  inputTokens: number;
  outputTokens: number;
  /** True when the provider sent no token count and it was estimated (about 4 characters per token). */
  estimated: boolean;
  /** Thinking tokens, when the provider reports them apart (already counted in outputTokens: they are billed as output). */
  thoughtTokens?: number;
  costUsd: number;
  durationMs: number;
}

export interface EmbeddingModel {
  readonly provider: string;
  /** Stored with every vector: vectors from two models can't be compared (ADR-024, point 4). */
  readonly model: string;
  /**
   * One vector per text, in order, each EMBEDDING_DIMENSIONS long. `kind`:
   * "document" for chunks, "query" for questions (providers that support it
   * tune the vector for each side of the search).
   */
  embed(texts: string[], kind: "document" | "query"): Promise<{ vectors: number[][]; usage: ModelUsage }>;
}

export interface ChatRequest {
  system: string;
  prompt: string;
  /** Ask for a JSON object back. */
  json?: boolean;
  /**
   * Ask for the lowest thinking the model allows (Gemini: thinkingLevel
   * MINIMAL, or LOW on models without MINIMAL). Not set: the model's own
   * default, nothing is sent. Used by graph extraction when
   * GEMINI_EXTRACT_THINKING=lowest (models/index.ts).
   */
  lowestThinking?: boolean;
}

export interface ChatModel {
  readonly provider: string;
  readonly model: string;
  generate(request: ChatRequest): Promise<{ text: string; usage: ModelUsage }>;
}

/**
 * A model call that failed. It carries the same facts as a failed page fetch
 * (status, network, Retry-After), so the queue decides retries with Phase 1's
 * own rule (decideRetry: 429, 5xx and network errors are retried with backoff;
 * anything else goes to the dead-letter queue at once).
 */
export class ModelCallError extends Error {
  readonly info: FailureInfo;

  constructor(message: string, info: FailureInfo) {
    super(message);
    this.name = "ModelCallError";
    this.info = info;
  }
}

/** The fetch function the adapters use; tests pass a fake one. */
export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;
