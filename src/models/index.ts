import { z } from "zod";

import { createLogger } from "../shared/logger.js";
import { FakeBatch, FakeChat, FakeEmbeddings } from "./fake.js";
import { GeminiChat, GeminiEmbeddings } from "./gemini.js";
import { GeminiBatch } from "./geminiBatch.js";
import type { BatchChatModel, ChatModel, EmbeddingModel, FetchFn } from "./types.js";

const log = createLogger("models");

/**
 * Which provider answers is a setting (ADR-024), read from the environment:
 *
 *   MODEL_PROVIDER          gemini (default) or fake: the chat model (answers)
 *   EMBEDDING_PROVIDER      gemini (default) or fake: the embedding model
 *   GEMINI_API_KEY          required when a provider is gemini (never logged)
 *   GEMINI_EMBEDDING_MODEL  default gemini-embedding-001
 *   GEMINI_CHAT_MODEL       default gemini-3.5-flash-lite (answers and graph extraction)
 *   GEMINI_EXTRACT_MODEL    not set (default): graph extraction uses
 *                           GEMINI_CHAT_MODEL, today's behaviour. Set: graph
 *                           extraction alone uses this model (answers and the
 *                           judge don't change). A cost test, Dec 8, 2026
 *                           (gemini-3.1-flash-lite; 2.5 is refused to new keys); not a decision
 *   GEMINI_EXTRACT_THINKING default (nothing sent: the model's own default) or
 *                           lowest: graph extraction calls ask for the lowest
 *                           thinking level the model allows (a cost
 *                           measurement, Dec 8, 2026; not a decision)
 *   GEMINI_EXTRACT_PROMPT   1 (default: the prompt today's graph was built
 *                           with) or 2: every node and edge must carry its own
 *                           supporting sentence, a table row's text for a row;
 *                           or 3: version 2 plus every elective in a requirement
 *                           list as its own edge (graph/prompts.ts; tests,
 *                           Dec 8, 2026, not decisions)
 *   JUDGE_PROVIDER          gemini (default) or fake: the LLM judge of the evaluation
 *   GEMINI_JUDGE_MODEL      default gemini-3.8-flash: a different model from the
 *                           one that answers (ADR-026, point 4: "two different
 *                           minds think better than one")
 *
 * No automatic fallback between providers (ADR-024): a failed call is retried
 * by the queue, then dead-lettered. Switching the embedding provider means
 * re-embedding every chunk: vectors are stored per model.
 *
 * OpenAI and DeepSeek (ADR-024 point 3) are not wired in yet: their adapter
 * file was stopped by the repository's GitHub guard on Dec 7 (it matches the
 * authorization header those APIs need); Jihad's call (NOW.md).
 */
export const PROVIDERS = ["gemini", "fake"] as const;
export type Provider = (typeof PROVIDERS)[number];

const settingsSchema = z.object({
  MODEL_PROVIDER: z.enum(PROVIDERS).default("gemini"),
  EMBEDDING_PROVIDER: z.enum(PROVIDERS).default("gemini"),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_EMBEDDING_MODEL: z.string().min(1).default("gemini-embedding-001"),
  GEMINI_CHAT_MODEL: z.string().min(1).default("gemini-3.5-flash-lite"),
  GEMINI_EXTRACT_MODEL: z.string().trim().min(1).optional(),
  GEMINI_EXTRACT_THINKING: z.enum(["default", "lowest"]).default("default"),
  GEMINI_EXTRACT_PROMPT: z.enum(["1", "2", "3"]).default("1").transform((v) => Number(v) as 1 | 2 | 3),
  JUDGE_PROVIDER: z.enum(PROVIDERS).default("gemini"),
  GEMINI_JUDGE_MODEL: z.string().min(1).default("gemini-3.8-flash"),
});

export type ModelSettings = z.infer<typeof settingsSchema>;

export function modelSettings(env: NodeJS.ProcessEnv = process.env): ModelSettings {
  const result = settingsSchema.safeParse(env);
  if (!result.success) throw new Error(`Invalid model settings: ${result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return result.data;
}

/** True when the chosen providers can run (a key is set where one is needed). Never reveals the key. */
export function modelsConfigured(settings: ModelSettings): boolean {
  const needsGemini = settings.MODEL_PROVIDER === "gemini" || settings.EMBEDDING_PROVIDER === "gemini";
  return !needsGemini || (settings.GEMINI_API_KEY ?? "").trim() !== "";
}

function geminiKey(settings: ModelSettings): string {
  const key = (settings.GEMINI_API_KEY ?? "").trim();
  if (key === "") throw new Error("GEMINI_API_KEY is not set (the gemini provider needs it; set MODEL_PROVIDER=fake and EMBEDDING_PROVIDER=fake to run without one)");
  return key;
}

export function createEmbeddingModel(settings: ModelSettings, fetchFn: FetchFn = fetch): EmbeddingModel {
  const model = settings.EMBEDDING_PROVIDER === "fake" ? new FakeEmbeddings() : new GeminiEmbeddings(geminiKey(settings), settings.GEMINI_EMBEDDING_MODEL, fetchFn);
  log.info("embedding model", { provider: model.provider, model: model.model });
  return model;
}

export function createChatModel(settings: ModelSettings, fetchFn: FetchFn = fetch): ChatModel {
  const model = settings.MODEL_PROVIDER === "fake" ? new FakeChat() : new GeminiChat(geminiKey(settings), settings.GEMINI_CHAT_MODEL, fetchFn);
  log.info("chat model", { provider: model.provider, model: model.model });
  return model;
}

/** The model name graph extraction uses: GEMINI_EXTRACT_MODEL when set, else the chat model. */
export function extractModelName(settings: ModelSettings): string {
  return settings.GEMINI_EXTRACT_MODEL ?? settings.GEMINI_CHAT_MODEL;
}

/**
 * The graph extractor (Part C): the chat model unless GEMINI_EXTRACT_MODEL
 * names another one. Same provider and interface; only the model differs.
 */
export function createExtractModel(settings: ModelSettings, fetchFn: FetchFn = fetch): ChatModel {
  if (settings.MODEL_PROVIDER === "fake" || !settings.GEMINI_EXTRACT_MODEL || settings.GEMINI_EXTRACT_MODEL === settings.GEMINI_CHAT_MODEL) return createChatModel(settings, fetchFn);
  const model = new GeminiChat(geminiKey(settings), settings.GEMINI_EXTRACT_MODEL, fetchFn);
  log.info("extract model", { provider: model.provider, model: model.model });
  return model;
}

/**
 * The graph extractor through the Batch API (Dec 8, 2026): the same model
 * extraction uses (extractModelName), half the price, answered later. The
 * fake provider gives a fake batch that answers at once (tests).
 */
export function createExtractBatchModel(settings: ModelSettings): BatchChatModel {
  const model = settings.MODEL_PROVIDER === "fake" ? new FakeBatch() : new GeminiBatch(geminiKey(settings), extractModelName(settings));
  log.info("extract batch model", { provider: model.provider, model: model.model });
  return model;
}

/**
 * The judge (ADR-026, point 4): a chat model like the others, behind the same
 * interface, but its own setting, so it is never the model it grades. A
 * judge set to the answering model is refused: the decision was two models.
 */
export function createJudgeModel(settings: ModelSettings, fetchFn: FetchFn = fetch): ChatModel {
  if (settings.JUDGE_PROVIDER === "gemini" && settings.MODEL_PROVIDER === "gemini" && settings.GEMINI_JUDGE_MODEL === settings.GEMINI_CHAT_MODEL) {
    throw new Error(`the judge must be a different model from the one that answers (both are ${settings.GEMINI_CHAT_MODEL}; ADR-026)`);
  }
  const model = settings.JUDGE_PROVIDER === "fake" ? new FakeChat(undefined, "fake-judge") : new GeminiChat(geminiKey(settings), settings.GEMINI_JUDGE_MODEL, fetchFn);
  log.info("judge model", { provider: model.provider, model: model.model });
  return model;
}
