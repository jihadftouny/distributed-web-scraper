import { UnrecoverableError, type Job } from "bullmq";
import { describe, expect, it } from "vitest";

import { FakeChat } from "../models/fake.js";
import { ModelCallError, type EmbeddingModel } from "../models/types.js";
import type { ModelJobData } from "../queue/modelQueue.js";
import type { Pool } from "../shared/db.js";
import { processModelJob, RetryModelJobLater } from "./modelJobs.js";

/** Model jobs reuse Phase 1's retry rule (decideRetry): 429, 5xx and network errors retry with backoff; the rest are dead letters at once. */

function failing(error: unknown): EmbeddingModel {
  return { provider: "fake", model: "failing", embed: () => Promise.reject(error) };
}
const job = (attemptsMade = 0) => ({ id: "ask-1", attemptsMade, data: { kind: "ask", question: "q", setting: 1, k: 8 } }) as unknown as Job<ModelJobData>;
const deps = (error: unknown) => ({ pool: {} as Pool, embedder: () => failing(error), chat: () => new FakeChat() });

describe("processModelJob failures", () => {
  it("retries a 429 after the provider's Retry-After when that is longer than the backoff", async () => {
    const error = await processModelJob(job(), deps(new ModelCallError("quota", { status: 429, retryAfterMs: 5_000 }))).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RetryModelJobLater);
    expect((error as RetryModelJobLater).retryDelayMs).toBe(5_000);
  });

  it("retries a network error", async () => {
    expect(await processModelJob(job(), deps(new ModelCallError("reset", { network: true }))).catch((e: unknown) => e)).toBeInstanceOf(RetryModelJobLater);
  });

  it("sends a 400 (a bad request never gets better) to the dead letters at once", async () => {
    expect(await processModelJob(job(), deps(new ModelCallError("bad", { status: 400 }))).catch((e: unknown) => e)).toBeInstanceOf(UnrecoverableError);
  });

  it("gives up after the last attempt", async () => {
    expect(await processModelJob(job(3), deps(new ModelCallError("down", { status: 503 }))).catch((e: unknown) => e)).toBeInstanceOf(UnrecoverableError);
  });

  it("never retries a bug or a missing key", async () => {
    expect(await processModelJob(job(), deps(new Error("GEMINI_API_KEY is not set"))).catch((e: unknown) => e)).toBeInstanceOf(UnrecoverableError);
  });
});

describe("judge jobs", () => {
  it("grade the answer with the judge model and record the call's cost in model_calls", async () => {
    const inserted: unknown[][] = [];
    const pool = { query: (_sql: string, params: unknown[]) => (inserted.push(params), Promise.resolve({ rows: [] })) } as unknown as Pool;
    const judge = new FakeChat(() => JSON.stringify({ grade: "partly_right", reason: "misses one program" }), "fake-judge");
    const judgeJob = { id: "judge-1", attemptsMade: 0, data: { kind: "judge", question: "q", expected: "a and b", answer: "a", refused: false } } as unknown as Job<ModelJobData>;
    const result = await processModelJob(judgeJob, { pool, embedder: () => failing(new Error("unused")), chat: () => new FakeChat(), judge: () => judge });
    expect(result).toMatchObject({ grade: "partly_right", judgeModel: "fake-judge" });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]![0]).toBe("judge");
    expect(inserted[0]![2]).toBe("fake-judge");
  });
});
