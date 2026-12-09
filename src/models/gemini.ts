import { estimateTokens } from "../rag/chunk.js";
import { postJson } from "./http.js";
import { costUsd, type PriceMode } from "./pricing.js";
import { EMBEDDING_DIMENSIONS, ModelCallError, type ChatModel, type ChatRequest, type EmbeddingModel, type FetchFn, type ModelUsage } from "./types.js";

/**
 * Google Gemini (ADR-024, the default): gemini-embedding-001 for vectors,
 * Gemini 3.5 Flash-Lite for answers. Plain REST calls; the key goes in the
 * x-goog-api-key header.
 */
export const BASE = "https://generativelanguage.googleapis.com/v1beta";
/** Texts per batch request (the API's limit is 100). */
const BATCH = 100;

/** Unit length. Google asks for it when the vector is shorter than the model's 3,072 (ADR-024: 1,536). */
export function normalize(vector: number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  return norm === 0 ? vector : vector.map((x) => x / norm);
}

export class GeminiEmbeddings implements EmbeddingModel {
  readonly provider = "gemini";

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly fetchFn: FetchFn,
    private readonly timeoutMs = 60_000,
  ) {}

  async embed(texts: string[], kind: "document" | "query"): Promise<{ vectors: number[][]; usage: ModelUsage }> {
    const startedAt = Date.now();
    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += BATCH) {
      const batch = texts.slice(start, start + BATCH);
      const body = {
        requests: batch.map((text) => ({
          model: `models/${this.model}`,
          content: { parts: [{ text }] },
          taskType: kind === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
          outputDimensionality: EMBEDDING_DIMENSIONS,
        })),
      };
      const answer = (await postJson(this.fetchFn, `${BASE}/models/${this.model}:batchEmbedContents`, { "x-goog-api-key": this.apiKey }, body, this.timeoutMs)) as {
        embeddings?: { values?: number[] }[];
      };
      const got = answer.embeddings ?? [];
      if (got.length !== batch.length || got.some((e) => !Array.isArray(e.values) || e.values.length !== EMBEDDING_DIMENSIONS)) {
        throw new ModelCallError(`Gemini returned ${got.length} embeddings for ${batch.length} texts, or the wrong length`, { status: 502 });
      }
      for (const e of got) vectors.push(normalize(e.values!));
    }
    // The batch endpoint sends no token count: estimated, and marked so.
    const inputTokens = texts.reduce((n, t) => n + estimateTokens(t), 0);
    return {
      vectors,
      usage: { provider: this.provider, model: this.model, kind: "embed", items: texts.length, inputTokens, outputTokens: 0, estimated: true, costUsd: costUsd(this.model, inputTokens, 0), durationMs: Date.now() - startedAt },
    };
  }
}

/**
 * Models whose lowest thinking level is LOW, not MINIMAL (Google's thinking
 * page, read Dec 8, 2026: https://aistudio.google.com/docs/thinking). Every
 * other Gemini 3 model there, gemini-3.5-flash-lite included, goes down to
 * MINIMAL ("little to no thinking"; it is also 3.5 Flash-Lite's default).
 */
const NO_MINIMAL = new Set(["gemini-3.8-flash", "gemini-3.1-pro-preview", "gemini-3-pro-preview", "gemini-2.5-flash-lite"]);

/** The lowest thinkingLevel the model accepts. */
export function lowestThinkingLevel(model: string): "MINIMAL" | "LOW" {
  return NO_MINIMAL.has(model) || model.startsWith("gemini-4-") ? "LOW" : "MINIMAL";
}

/**
 * The generateContent request body for a chat request. The synchronous call
 * sends it as is; the Batch API sends the same object as each line's
 * "request" (models/geminiBatch.ts), so both paths ask exactly the same thing.
 */
export function generateContentBody(request: ChatRequest, model: string): Record<string, unknown> {
  return {
    systemInstruction: { parts: [{ text: request.system }] },
    contents: [{ role: "user", parts: [{ text: request.prompt }] }],
    generationConfig: {
      temperature: 0,
      ...(request.json || request.schema ? { responseMimeType: "application/json" } : {}),
      ...(request.schema ? { responseSchema: request.schema } : {}),
      ...(request.lowestThinking ? { thinkingConfig: { thinkingLevel: lowestThinkingLevel(model) } } : {}),
    },
  };
}

/** A GenerateContentResponse, as far as this code reads it. */
export interface GenerateContentResponse {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}

/**
 * The text and the usage of one GenerateContentResponse (shared by the
 * synchronous call and the Batch API's result lines). Thinking is billed as
 * output (Google's pricing page). mode "batch" prices it at the Batch API's
 * half price. No text: a ModelCallError.
 */
export function readGenerateContentResponse(answer: GenerateContentResponse, request: ChatRequest, model: string, durationMs: number, mode: PriceMode = "standard"): { text: string; usage: ModelUsage } {
  const parts = answer.candidates?.[0]?.content?.parts ?? [];
  const text = parts
    .filter((p) => !p.thought)
    .map((p) => p.text ?? "")
    .join("");
  if (text === "") throw new ModelCallError(`Gemini returned no text (finish reason ${answer.candidates?.[0]?.finishReason ?? "none"})`, { status: 502 });
  const meta = answer.usageMetadata ?? {};
  const inputTokens = meta.promptTokenCount ?? estimateTokens(request.system + request.prompt);
  const outputTokens = (meta.candidatesTokenCount ?? estimateTokens(text)) + (meta.thoughtsTokenCount ?? 0);
  return {
    text,
    usage: {
      provider: "gemini",
      model,
      kind: "generate",
      items: 1,
      inputTokens,
      outputTokens,
      thoughtTokens: meta.thoughtsTokenCount ?? 0,
      estimated: meta.promptTokenCount === undefined,
      costUsd: costUsd(model, inputTokens, outputTokens, mode),
      durationMs,
    },
  };
}

export class GeminiChat implements ChatModel {
  readonly provider = "gemini";

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly fetchFn: FetchFn,
    private readonly timeoutMs = 90_000,
  ) {}

  async generate(request: ChatRequest): Promise<{ text: string; usage: ModelUsage }> {
    const startedAt = Date.now();
    const answer = (await postJson(this.fetchFn, `${BASE}/models/${this.model}:generateContent`, { "x-goog-api-key": this.apiKey }, generateContentBody(request, this.model), this.timeoutMs)) as GenerateContentResponse;
    return readGenerateContentResponse(answer, request, this.model, Date.now() - startedAt);
  }
}
