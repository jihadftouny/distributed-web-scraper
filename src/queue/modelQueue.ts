import { createHash } from "node:crypto";

import { Queue, type JobsOptions } from "bullmq";
import type { Redis } from "ioredis";

import { DEFAULT_RETRY_POLICY } from "../crawler/backoff.js";
import type { ChunkSetting } from "../rag/chunk.js";

/**
 * The model queue (the brief: "all embedding and LLM work runs as queued jobs
 * on your workers, never inside an API request, reusing your Phase 1 retries,
 * backoff and dead-letter queue"). A second BullMQ queue beside the crawl
 * queue, taken by the same worker containers.
 *
 * - index: chunk and embed one version under one setting (rag/indexer.ts).
 *   Its id comes from the version and the setting, so adding it twice keeps one job.
 * - ask: answer one question (rag/answer.ts, or graph/answer.ts in graph
 *   mode); the caller waits for the result.
 * - search: the hybrid search alone (GET /search/hybrid: the question's
 *   embedding is a model call, so it runs here, never in the API).
 * - extract: graph extraction of one chunk (graph/pipeline.ts, Part C).
 *   Its id comes from the chunk, so adding it twice keeps one job.
 * - judge: one grade from the LLM judge (eval/judge.ts, Part B).
 *
 * Retries are Phase 1's: the same attempts and the "decided" backoff, the
 * delay worked out by decideRetry() from the failed call (429, 5xx and network
 * errors are retried, with Retry-After honoured; anything else is not).
 * Failed jobs are kept: they are this queue's dead letters, as for crawls.
 */
export const MODEL_QUEUE = "models";

export interface IndexJobData {
  kind: "index";
  versionId: string;
  setting: ChunkSetting;
}

export type AskMode = "rag" | "graph";

export interface AskJobData {
  kind: "ask";
  question: string;
  site?: string;
  setting: ChunkSetting;
  k: number;
  /** rag (default): hybrid retrieval; graph: the knowledge graph first (Part C.6). */
  mode?: AskMode;
}

export interface SearchJobData {
  kind: "search";
  question: string;
  site?: string;
  setting: ChunkSetting;
  k: number;
}

export interface ExtractJobData {
  kind: "extract";
  chunkId: string;
}

export interface JudgeJobData {
  kind: "judge";
  question: string;
  expected: string;
  answer: string;
  refused: boolean;
}

export type ModelJobData = IndexJobData | AskJobData | SearchJobData | ExtractJobData | JudgeJobData;

export const MODEL_JOB_OPTIONS: JobsOptions = {
  attempts: DEFAULT_RETRY_POLICY.maxAttempts,
  backoff: { type: "decided" },
  removeOnComplete: { age: 24 * 3600 },
  removeOnFail: false,
};

export function createModelQueue(connection: Redis): Queue<ModelJobData> {
  return new Queue<ModelJobData>(MODEL_QUEUE, { connection, defaultJobOptions: MODEL_JOB_OPTIONS });
}

export function indexJobId(versionId: string, setting: ChunkSetting): string {
  return `index-${versionId}-s${setting}`;
}

export function askJobId(question: string): string {
  return `ask-${Date.now().toString(36)}-${createHash("sha1").update(question).digest("hex").slice(0, 10)}`;
}

/**
 * Bulk work waits behind questions: BullMQ runs jobs with no priority first,
 * so index jobs carry a priority (any number) and an "ask" job, which has
 * none, never queues behind a full re-index.
 */
export const INDEX_JOB_PRIORITY = 10;

/** Index jobs for these versions (both settings by default); returns how many were added. */
export async function enqueueIndexJobs(queue: Queue<ModelJobData>, versionIds: string[], settings: ChunkSetting[] = [1, 2]): Promise<number> {
  const jobs = versionIds.flatMap((versionId) =>
    settings.map((setting) => ({ name: "index", data: { kind: "index" as const, versionId, setting }, opts: { jobId: indexJobId(versionId, setting), priority: INDEX_JOB_PRIORITY } })),
  );
  for (let i = 0; i < jobs.length; i += 500) await queue.addBulk(jobs.slice(i, i + 500));
  return jobs.length;
}

export function extractJobId(chunkId: string): string {
  return `extract-${chunkId}`;
}

/** Extraction jobs for these chunks, behind questions like index jobs; returns how many were added. */
export async function enqueueExtractJobs(queue: Queue<ModelJobData>, chunkIds: string[]): Promise<number> {
  const jobs = chunkIds.map((chunkId) => ({ name: "extract", data: { kind: "extract" as const, chunkId }, opts: { jobId: extractJobId(chunkId), priority: INDEX_JOB_PRIORITY } }));
  for (let i = 0; i < jobs.length; i += 500) await queue.addBulk(jobs.slice(i, i + 500));
  return jobs.length;
}

/** A job the caller waits on (ask, search, judge): its own id, few attempts, gone after an hour. */
export function waitedJobId(kind: string, text: string): string {
  return `${kind}-${Date.now().toString(36)}-${createHash("sha1").update(text + Math.random()).digest("hex").slice(0, 10)}`;
}
