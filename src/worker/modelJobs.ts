import { UnrecoverableError, type Job } from "bullmq";

import { decideRetry, DEFAULT_RETRY_POLICY } from "../crawler/backoff.js";
import { failureInfoOf } from "../crawler/retry.js";
import { ModelCallError, type ChatModel, type EmbeddingModel } from "../models/types.js";
import type { ModelJobData } from "../queue/modelQueue.js";
import { judgeAnswer, type Judgement } from "../eval/judge.js";
import { answerWithGraph } from "../graph/answer.js";
import { chunksOfVersion, extractChunk, GRAPH_SETTING, type ExtractResult, type ExtractThinking } from "../graph/pipeline.js";
import type { PendingAdded } from "../graph/pending.js";
import type { ExtractPromptVersion } from "../graph/prompts.js";
import { answerQuestion, type Answer } from "../rag/answer.js";
import { indexVersion, recordUsage, type IndexResult } from "../rag/indexer.js";
import { hybridSearch, type RetrievedChunk } from "../rag/retrieve.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";

const log = createLogger("model-jobs");

/** Thrown to the queue when a job should run again later; carries the delay decideRetry() chose. */
export class RetryModelJobLater extends Error {
  constructor(
    readonly retryDelayMs: number,
    reason: string,
  ) {
    super(reason);
    this.name = "RetryModelJobLater";
  }
}

export interface ModelJobDeps {
  pool: Pool;
  /** Made on first use: a worker without a key still crawls, and its model jobs fail with the reason. */
  embedder: () => EmbeddingModel;
  chat: () => ChatModel;
  /** Graph extraction's model (GEMINI_EXTRACT_MODEL); the chat model when not set. */
  extractChat?: () => ChatModel;
  /** The LLM judge (eval/judge.ts): its own model (ADR-026). Only judge jobs make it. */
  judge?: () => ChatModel;
  /**
   * Called when an index job wrote a new version's setting-1 chunks: queues
   * their graph extraction (the brief's updates: a new version is
   * re-extracted). Not set: no extraction follows indexing.
   */
  queueExtraction?: (chunkIds: string[]) => Promise<number>;
  /**
   * Decision C3 (GRAPH_ON_INDEX=pending, the default): called instead of
   * queueExtraction when an index job wrote a new version's setting-1
   * chunks: the old version's facts go at once, the chunks join the waiting
   * list (graph/pending.ts). Wins over queueExtraction when both are set.
   */
  addToPending?: (versionId: string) => Promise<PendingAdded>;
  /** GRAPH_PENDING_THRESHOLD: send the list when it holds this many pages (not set: never automatically). */
  pendingThreshold?: number | null;
  /** Sends the waiting list as one batch job (the threshold's action). */
  sendPending?: () => Promise<void>;
  /** Graph extraction's thinking setting (GEMINI_EXTRACT_THINKING); default when not set. */
  extractThinking?: ExtractThinking;
  /** Graph extraction's prompt version (GEMINI_EXTRACT_PROMPT); version 1 when not set. */
  extractPrompt?: ExtractPromptVersion;
}

export type ModelJobResult = IndexResult | Answer | ExtractResult | Judgement | RetrievedChunk[];

/** Runs one job's work (the dispatch, apart from the failure handling below). */
async function run(data: ModelJobData, deps: ModelJobDeps): Promise<ModelJobResult> {
  switch (data.kind) {
    case "index": {
      const result = await indexVersion(deps.pool, deps.embedder(), data.versionId, data.setting);
      if (result.outcome === "indexed" && data.setting === GRAPH_SETTING && deps.addToPending) {
        const added = await deps.addToPending(data.versionId);
        log.info("graph re-read waits for the batch (decision C3)", { versionId: data.versionId, chunksAdded: added.chunksAdded, pagesWaiting: added.pagesWaiting, threshold: deps.pendingThreshold ?? "off" });
        if (deps.pendingThreshold && deps.sendPending && added.pagesWaiting >= deps.pendingThreshold) {
          log.info("waiting list reached the threshold: sending it as one batch", { pagesWaiting: added.pagesWaiting, threshold: deps.pendingThreshold });
          await deps.sendPending();
        }
      } else if (result.outcome === "indexed" && data.setting === GRAPH_SETTING && deps.queueExtraction) {
        const added = await deps.queueExtraction(await chunksOfVersion(deps.pool, data.versionId));
        log.info("graph extraction queued for the new version", { versionId: data.versionId, jobs: added });
      }
      return result;
    }
    case "ask": {
      const params = { question: data.question, site: data.site, setting: data.setting, k: data.k };
      return data.mode === "graph" ? answerWithGraph(deps.pool, deps.embedder(), deps.chat(), params) : answerQuestion(deps.pool, deps.embedder(), deps.chat(), params);
    }
    case "search":
      return hybridSearch(deps.pool, deps.embedder(), { question: data.question, site: data.site, setting: data.setting, k: data.k });
    case "extract":
      return extractChunk(deps.pool, (deps.extractChat ?? deps.chat)(), data.chunkId, undefined, deps.extractThinking, deps.extractPrompt);
    case "judge": {
      if (!deps.judge) throw new Error("this worker has no judge model");
      const judgement = await judgeAnswer(deps.judge(), data);
      // Every model call's cost goes into model_calls, the judge's too.
      await recordUsage(deps.pool, "judge", judgement.usage);
      log.info("answer judged", { grade: judgement.grade ?? "invalid", model: judgement.judgeModel, costUsd: judgement.usage.costUsd.toFixed(6) });
      return judgement;
    }
  }
}

/**
 * One model job (index or ask), with Phase 1's failure handling: a failed
 * model call is retried when decideRetry() says so (429, 5xx, network),
 * otherwise the job goes to the dead letters at once. Anything else (a bug,
 * a missing key) is not retried.
 */
export async function processModelJob(job: Job<ModelJobData>, deps: ModelJobDeps): Promise<ModelJobResult> {
  const startedAt = Date.now();
  log.info("model job started", { jobId: job.id, kind: job.data.kind, attempt: job.attemptsMade + 1 });
  try {
    const data = job.data;
    const result = await run(data, deps);
    log.info("model job done", { jobId: job.id, kind: data.kind, ms: Date.now() - startedAt });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const info = error instanceof ModelCallError ? error.info : failureInfoOf(error);
    if (info === null) {
      log.error("model job failed: not retryable", { jobId: job.id, error, stack: error instanceof Error ? error.stack : undefined });
      throw new UnrecoverableError(message);
    }
    const decision = decideRetry(info, job.attemptsMade + 1, DEFAULT_RETRY_POLICY);
    if (!decision.retry) {
      log.warn("model job failed for good (dead letter)", { jobId: job.id, reason: decision.reason });
      throw new UnrecoverableError(`${decision.reason} (last error: ${message})`);
    }
    log.info("model job will retry", { jobId: job.id, reason: decision.reason });
    throw new RetryModelJobLater(decision.delayMs, `${decision.reason} (last error: ${message})`);
  }
}
