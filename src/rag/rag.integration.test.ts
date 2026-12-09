import { randomUUID } from "node:crypto";

import { QueueEvents, Worker } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { deleteKeysUnder, deleteSiteRows } from "../../test/support/cleanup.js";
import { DATABASE_URL, postgresAvailable, REDIS_URL, redisAvailable } from "../../test/support/services.js";
import { contentHash, type CleanDocument } from "../crawler/documents.js";
import { PgDocumentStore } from "../crawler/documentStore.js";
import type { Block } from "../crawler/clean.js";
import { FakeChat, FakeEmbeddings } from "../models/fake.js";
import { createModelQueue, enqueueIndexJobs, indexJobId, MODEL_QUEUE, type ModelJobData } from "../queue/modelQueue.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { processModelJob } from "../worker/modelJobs.js";
import { answerQuestion } from "./answer.js";
import { indexVersion } from "./indexer.js";
import { hybridSearch } from "./retrieve.js";
import { RERANK_SYSTEM } from "./rerank.js";

/**
 * Part A end to end on the real Postgres (pgvector) and Redis, with the fake
 * models (no network, no cost): indexing with the cache, re-indexing a new
 * version, hybrid retrieval with the site filter and latest versions only,
 * cited answers from two sites, Stanford's names gone before chunking, and an
 * index job run by a real BullMQ worker.
 *
 * Every row is under sites of this file's own, and every vector under a fake
 * model name of its own, so runs never share data.
 */
const available = (await redisAvailable()) && (await postgresAvailable());
const RUN = randomUUID().slice(0, 8);
const SITE_A = `ragtest-a-${RUN}`;
const SITE_B = `ragtest-b-${RUN}`;
const MODEL = `fake-embedding-${RUN}`;

let pool: Pool;
let store: PgDocumentStore;
const embedder = new FakeEmbeddings(MODEL);

const p = (text: string): Block => ({ type: "paragraph", text });

function doc(site: string, key: string, title: string, blocks: Block[], courseCode: string | null = key): CleanDocument {
  return { site, documentKey: key, url: `https://${site}.example/${encodeURIComponent(key)}`, title, blocks, links: [], courseCode, contentHash: contentHash(title, blocks), crawledAt: new Date() };
}

async function versionId(site: string, key: string, version: number): Promise<string> {
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM versions WHERE site = $1 AND document_key = $2 AND version = $3", [site, key, version]);
  return rows[0]!.id;
}

beforeAll(async () => {
  if (!available) return;
  pool = createPool(DATABASE_URL);
  await runMigrations(pool);
  store = new PgDocumentStore(pool);
});

afterAll(async () => {
  if (!pool) return;
  for (const site of [SITE_A, SITE_B, "stanford"]) await deleteSiteRows(pool, site);
  await pool.query("DELETE FROM embeddings WHERE model = $1", [MODEL]);
  await pool.query("DELETE FROM model_calls WHERE model = ANY($1::text[])", [[MODEL, "fake-chat"]]);
  await pool.end();
});

describe.runIf(available)("Part A: indexing, re-indexing and retrieval", () => {
  it("indexes a version, then re-indexes only what changed, and old chunks stop being retrieved", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    try {
      await store.saveVersion(doc(SITE_A, "ML 101", "Machine Learning", [p("ML 101 Machine Learning"), p("Supervised learning, regression and neural networks.")]));
      await store.saveVersion(doc(SITE_A, "ML 102", "Deep Learning", [p("ML 102 Deep Learning"), p("Convolutional networks for images.")]));
      const v1 = await versionId(SITE_A, "ML 101", 1);
      const first = await indexVersion(pool, embedder, v1, 1);
      expect(first).toMatchObject({ outcome: "indexed", chunks: 1, cacheHits: 0, embedded: 1 });
      expect(await indexVersion(pool, embedder, v1, 1)).toMatchObject({ outcome: "already-indexed", chunks: 1 });
      await indexVersion(pool, embedder, await versionId(SITE_A, "ML 102", 1), 1);

      // The same text in setting 2 (it fits in 200 tokens too): a cache hit, nothing embedded.
      const calls = embedder.calls.length;
      expect(await indexVersion(pool, embedder, v1, 2)).toMatchObject({ outcome: "indexed", cacheHits: 1, embedded: 0 });
      expect(embedder.calls.length).toBe(calls);

      // A new version of ML 101: only it is re-chunked; the search no longer returns version 1.
      await store.saveVersion(doc(SITE_A, "ML 101", "Machine Learning", [p("ML 101 Machine Learning"), p("Supervised learning, regression, neural networks and transformers.")]));
      const v2 = await versionId(SITE_A, "ML 101", 2);
      expect(await indexVersion(pool, embedder, v2, 1)).toMatchObject({ outcome: "indexed", embedded: 1 });
      expect(await indexVersion(pool, embedder, v1, 1)).toMatchObject({ outcome: "not-current" });

      const hits = await hybridSearch(pool, embedder, { question: "machine learning transformers", site: SITE_A, setting: 1, k: 5 });
      expect(hits[0]).toMatchObject({ documentKey: "ML 101", version: 2 });
      expect(hits.every((h) => !(h.documentKey === "ML 101" && h.version === 1))).toBe(true);
      expect(hits[0]!.vectorRank).not.toBeNull();
      expect(hits[0]!.keywordRank).not.toBeNull();

      // The code logs each step: the cache, each version, the search.
      expect(lines.some((l) => /\[indexer\] embedding cache model=\S+ texts=1 hits=1 misses=0/.test(l))).toBe(true);
      expect(lines.some((l) => /\[indexer\] version indexed versionId=\d+ setting=1 outcome=indexed chunks=1/.test(l))).toBe(true);
      expect(lines.some((l) => /\[retrieve\] hybrid search site=ragtest-a-\S+ setting=1 vectorHits=\d+ keywordHits=\d+ sameTextDropped=\d+ returned=\d+/.test(l))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("filters by site, and answers from two sites citing both", async () => {
    await store.saveVersion(doc(SITE_B, "CS 229", "Machine Learning", [p("CS 229 Machine Learning"), p("Machine learning with supervised learning and kernels.")]));
    await indexVersion(pool, embedder, await versionId(SITE_B, "CS 229", 1), 1);

    const onlyB = await hybridSearch(pool, embedder, { question: "machine learning", site: SITE_B, setting: 1, k: 5 });
    expect(new Set(onlyB.map((h) => h.site))).toEqual(new Set([SITE_B]));

    // The fake chat cites every source it is given: [1] and the first source of the other site.
    const chat = new FakeChat((request) => {
      // The default re-ranks RAG mode (ADR-035): the ranking call keeps the search's order.
      if (request.system === RERANK_SYSTEM) return JSON.stringify({ order: [] });
      const sources = [...request.prompt.matchAll(/^\[(\d+)\] .*\nURL: https:\/\/(\S+?)\.example/gm)].map((m) => ({ n: Number(m[1]), site: m[2]! }));
      const firstOf = (site: string) => sources.find((s) => s.site === site)!.n;
      const a = firstOf(SITE_A);
      const b = firstOf(SITE_B);
      return JSON.stringify({ refused: false, answer: `Both teach machine learning [${a}][${b}], and also [99].`, citations: [{ source: a, snippet: "Machine Learning" }, { source: b, snippet: "supervised learning and kernels" }] });
    });
    const answer = await answerQuestion(pool, embedder, chat, { question: "How do the machine learning courses at the two sites differ?", setting: 1, k: 1, sites: [SITE_A, SITE_B] });
    expect(answer.refused).toBe(false);
    expect(new Set(answer.citations.map((c) => new URL(c.url).hostname))).toEqual(new Set([`${SITE_A}.example`, `${SITE_B}.example`]));
    expect(answer.removedCitations).toEqual([99]);
    expect(answer.answer).not.toContain("[99]");
    expect(chat.requests.filter((r) => r.system === RERANK_SYSTEM)).toHaveLength(1);
  });

  it("refuses when nothing is retrieved, without calling the model", async () => {
    const chat = new FakeChat();
    const answer = await answerQuestion(pool, embedder, chat, { question: "zzqx qqzx", site: `${SITE_A}-nothing`, setting: 1, k: 5 });
    expect(answer).toMatchObject({ refused: true, citations: [] });
    expect(chat.requests).toHaveLength(0);
  });

  it("removes Stanford's instructors' names before chunking (ADR-025)", async () => {
    await store.saveVersion(
      doc("stanford", "CS 999", "Test Course", [p("CS 999: Test Course"), p("A course on testing taught by Jane Doe."), p("Instructors: Doe, J. (PI)"), { type: "list", text: "2026-2027 Autumn LEC Mon 10:00 at Room 1 with Doe, J. (PI)" }]),
    );
    const id = await versionId("stanford", "CS 999", 1);
    await indexVersion(pool, embedder, id, 1);
    const { rows } = await pool.query<{ text: string }>("SELECT text FROM chunks WHERE version_id = $1", [id]);
    const all = rows.map((r) => r.text).join("\n");
    expect(all).toContain("A course on testing taught by the instructor.");
    expect(all).not.toMatch(/Doe/);
  });
});

describe.runIf(available)("Part A: index jobs on the queue", () => {
  it("puts index jobs behind questions: an ask waits in the plain list, index jobs in the prioritized one", async () => {
    const connection = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
    const queue = createModelQueue(connection);
    try {
      await enqueueIndexJobs(queue, ["999999"], [1]);
      await queue.add("ask", { kind: "ask", question: "q", setting: 1, k: 8 });
      // BullMQ takes the plain waiting list before the prioritized one.
      expect((await queue.getWaiting()).map((j) => j.data.kind)).toEqual(["ask"]);
      expect((await queue.getPrioritized()).map((j) => j.data.kind)).toEqual(["index"]);
    } finally {
      await queue.obliterate({ force: true });
      await queue.close();
      await deleteKeysUnder(connection, `bull:${MODEL_QUEUE}`);
      connection.disconnect();
    }
  });

  it("a worker takes an index job and stores the chunks (the brief: model work as queued jobs)", async () => {
    const connection = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
    const queue = createModelQueue(connection);
    const events = new QueueEvents(MODEL_QUEUE, { connection: new Redis(REDIS_URL, { maxRetriesPerRequest: null }) });
    const worker = new Worker<ModelJobData>(MODEL_QUEUE, (job) => processModelJob(job, { pool, embedder: () => embedder, chat: () => new FakeChat() }), {
      connection: new Redis(REDIS_URL, { maxRetriesPerRequest: null }),
    });
    try {
      await events.waitUntilReady();
      await store.saveVersion(doc(SITE_B, "CS 230", "Deep Learning", [p("CS 230 Deep Learning"), p("Neural networks.")]));
      const id = await versionId(SITE_B, "CS 230", 1);
      expect(await enqueueIndexJobs(queue, [id], [1])).toBe(1);
      const job = await queue.getJob(indexJobId(id, 1));
      expect(await job!.waitUntilFinished(events, 15_000)).toMatchObject({ outcome: "indexed", chunks: 1 });
    } finally {
      await worker.close();
      await events.close();
      await queue.obliterate({ force: true });
      await queue.close();
      await deleteKeysUnder(connection, `bull:${MODEL_QUEUE}`);
      connection.disconnect();
    }
  });
});
