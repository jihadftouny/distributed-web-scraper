import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { deleteSiteRows } from "../../test/support/cleanup.js";
import { DATABASE_URL, postgresAvailable } from "../../test/support/services.js";
import type { Block } from "../crawler/clean.js";
import { contentHash, type CleanDocument } from "../crawler/documents.js";
import { PgDocumentStore } from "../crawler/documentStore.js";
import { FakeBatch, FakeChat, FakeEmbeddings } from "../models/fake.js";
import type { ChatRequest } from "../models/types.js";
import { indexVersion } from "../rag/indexer.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { advanceJob, ingestResults, type JobRow, pollJob, submitJob, takenHashes, writeCachedChunks } from "./batch.js";
import { extractChunk } from "./pipeline.js";
import type { CourseCatalog } from "./resolve.js";

/**
 * The Batch API path on the real Postgres, with fake models: a text answered
 * by the batch is stored exactly as the synchronous job stores it (cache,
 * rejections, graph and evidence), an answer is applied once however often
 * the ingest runs, a resumed job is never created twice, and a failed answer
 * frees its text for a later job.
 */
const available = await postgresAvailable();
const RUN = randomUUID().slice(0, 8);
const SITE = `batchtest-${RUN}`;
const MODEL = `fake-embedding-${RUN}`;
const CHAT = `fake-batch-extract-${RUN}`;
const catalog: CourseCatalog = { codes: new Set(), formerly: new Map() };

let pool: Pool;
let store: PgDocumentStore;
let dir: string;
const p = (text: string): Block => ({ type: "paragraph", text });

/** The same fake extractor for both paths: the prerequisite sentence, plus one item outside the ontology (a rejection). */
function extractor(request: ChatRequest): string {
  const own = /THIS COURSE: (\S+ \d+)/.exec(request.prompt)?.[1];
  const edges: unknown[] = [{ type: "PREREQUISITE_OF", from: "x", to: "y", span: "Prerequisites" }];
  for (const m of request.prompt.matchAll(/Prerequisites?: ([^.]+)\./g)) {
    for (const code of m[1]!.match(/BT \d+/g) ?? []) edges.push({ type: "REQUIRES", from: own, to: code, kind: "required", span: m[0] });
  }
  return JSON.stringify({ nodes: [{ type: "Topic", name: "graphs", span: "graphs" }], edges });
}

async function save(key: string, text: string): Promise<{ chunkId: string; hash: string }> {
  const blocks = [p(`${key} Course`), p(text)];
  const doc: CleanDocument = { site: SITE, documentKey: key, url: `https://${SITE}.example/${encodeURIComponent(key)}`, title: "Course", blocks, links: [], courseCode: key, contentHash: contentHash("Course", blocks), crawledAt: new Date() };
  await store.saveVersion(doc);
  const { rows: v } = await pool.query<{ id: string }>("SELECT id FROM versions WHERE site = $1 AND document_key = $2 ORDER BY version DESC LIMIT 1", [SITE, key]);
  await indexVersion(pool, new FakeEmbeddings(MODEL), v[0]!.id, 1);
  const { rows } = await pool.query<{ id: string; content_hash: string }>("SELECT id, content_hash FROM chunks WHERE version_id = $1 AND setting = 1", [v[0]!.id]);
  return { chunkId: rows[0]!.id, hash: rows[0]!.content_hash };
}

/** Everything stored for a text and its chunk, with no ids: what must be identical whichever path answered. */
async function snapshot(hash: string, chunkId: string) {
  const cache = (await pool.query("SELECT result, rejected FROM kg_extractions WHERE content_hash = $1 AND model = $2", [hash, CHAT])).rows;
  const rejections = (await pool.query("SELECT chunk_id, item, reason FROM kg_rejections WHERE content_hash = $1 AND model = $2 ORDER BY reason, item::text", [hash, CHAT])).rows;
  const evidence = (
    await pool.query(
      `SELECT coalesce(n.type || ' ' || n.key, e.type || ' ' || s.key || ' > ' || d.key || ' ' || e.props::text) AS what, v.span, v.method, v.document_version, v.source_url
         FROM kg_evidence v LEFT JOIN kg_node n ON n.id = v.node_id LEFT JOIN kg_edge e ON e.id = v.edge_id
         LEFT JOIN kg_node s ON s.id = e.src_id LEFT JOIN kg_node d ON d.id = e.dst_id
        WHERE v.chunk_id = $1 ORDER BY 1, 2, 3`,
      [chunkId],
    )
  ).rows;
  return { cache, rejections, evidence };
}

async function forget(hash: string, chunkId: string): Promise<void> {
  await pool.query("DELETE FROM kg_extractions WHERE content_hash = $1 AND model = $2", [hash, CHAT]);
  await pool.query("DELETE FROM kg_rejections WHERE content_hash = $1 AND model = $2", [hash, CHAT]);
  await pool.query("DELETE FROM kg_evidence WHERE chunk_id = $1", [chunkId]);
  await pool.query("DELETE FROM kg_node WHERE key LIKE $1", [`${SITE}:%`]);
}

const calls = async (purpose: string) => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM model_calls WHERE model = $1 AND purpose = $2", [CHAT, purpose])).rows[0]!.n);

beforeAll(async () => {
  if (!available) return;
  pool = createPool(DATABASE_URL);
  await runMigrations(pool);
  store = new PgDocumentStore(pool);
  dir = mkdtempSync(join(tmpdir(), "batch-it-"));
});

afterAll(async () => {
  if (!pool) return;
  await pool.query("DELETE FROM kg_batch_jobs WHERE model = $1", [CHAT]);
  await pool.query("DELETE FROM kg_node WHERE key LIKE $1", [`${SITE}:%`]);
  await deleteSiteRows(pool, SITE);
  await pool.query("DELETE FROM kg_extractions WHERE model = $1", [CHAT]);
  await pool.query("DELETE FROM embeddings WHERE model = $1", [MODEL]);
  await pool.query("DELETE FROM model_calls WHERE model = ANY($1::text[])", [[MODEL, CHAT]]);
  await pool.end();
  rmSync(dir, { recursive: true, force: true });
});

describe.runIf(available)("graph extraction through the Batch API", () => {
  it("stores a batch answer exactly as the synchronous job stores the same text (cache, rejections, graph, evidence)", async () => {
    const { chunkId, hash } = await save("BT 450", "Prerequisites: BT 310 and BT 240. It covers graphs.");

    // The synchronous path.
    await extractChunk(pool, new FakeChat(extractor, CHAT), chunkId, catalog);
    const sync = await snapshot(hash, chunkId);
    expect(sync.cache).toHaveLength(1);
    expect(sync.rejections.map((r) => r.reason)).toEqual(['relation "PREREQUISITE_OF" is not in the ontology']);
    expect(sync.evidence.filter((e) => String(e.what).startsWith("REQUIRES"))).toHaveLength(2);

    // The same text through the batch path, from nothing.
    await forget(hash, chunkId);
    const batch = new FakeBatch(extractor, CHAT);
    const job = await submitJob(pool, batch, { displayName: `same-${RUN}`, texts: [{ contentHash: hash, chunkId, estInputTokens: 900, mode: "ingest" }], promptVersion: 1, thinking: "default", projectedUsd: 0.002, dir });
    expect(job.state).toBe("submitted");
    const polled = await pollJob(pool, batch, job, "default", dir);
    expect(polled).toMatchObject({ state: "ingested", summary: { ingested: 1, failed: 0, missing: 0 } });
    await writeCachedChunks(pool, CHAT, 1, 2);
    expect(await snapshot(hash, chunkId)).toEqual(sync);
    expect(await calls("extract")).toBe(1);
    expect(await calls("extract-batch")).toBe(1);

    // Applying the same answers again changes nothing: no second cost, rejection or cache row.
    const again = await ingestResults(pool, { ...job, state: "succeeded" }, batch.parseResults(batch.files.get(`${job.batch_name}/responses`)!, new Map()));
    expect(again).toMatchObject({ ingested: 0, skipped: 1 });
    expect(await calls("extract-batch")).toBe(1);
    expect(await snapshot(hash, chunkId)).toEqual(sync);

    // A second run of the same submit finds the job and starts nothing.
    await submitJob(pool, batch, { displayName: `same-${RUN}`, texts: [], promptVersion: 1, thinking: "default", projectedUsd: 0, dir });
    expect(batch.created).toBe(1);
  });

  it("never creates a job twice after a crash between creating it and saving its name", async () => {
    const { chunkId, hash } = await save("BT 500", "Prerequisite: BT 450.");
    const batch = new FakeBatch(extractor, CHAT);
    const name = `crash-${RUN}`;
    const { rows } = await pool.query<JobRow>(
      `INSERT INTO kg_batch_jobs (display_name, model, prompt_version, state, requests, est_input_tokens, projected_usd) VALUES ($1, $2, 1, 'building', 1, 900, 0.002) RETURNING *`,
      [name, CHAT],
    );
    await pool.query("INSERT INTO kg_batch_items (job_id, key, content_hash, chunk_id, mode, est_input_tokens) VALUES ($1, $2, $2, $3, 'ingest', 900)", [rows[0]!.id, hash, chunkId]);
    // Uploaded and created at Google, then the process died before the name was saved.
    const fileName = await batch.upload("", name);
    const createdName = await batch.create(fileName, name);
    await pool.query("UPDATE kg_batch_jobs SET state = 'uploaded', file_name = $2 WHERE id = $1", [rows[0]!.id, fileName]);
    const resumed = await advanceJob(pool, batch, { ...rows[0]!, state: "uploaded", file_name: fileName }, "default", dir);
    expect(resumed).toMatchObject({ state: "submitted", batch_name: createdName });
    expect(batch.created).toBe(1);
  });

  it("marks a failed answer and frees its text for a later job; an answered text is never sent again", async () => {
    const ok = await save("BT 610", "Prerequisite: BT 500.");
    const bad = await save("BT 620", "Prerequisite: BT 610.");
    const batch = new FakeBatch(extractor, CHAT, new Set([bad.hash]));
    const job = await submitJob(pool, batch, {
      displayName: `fail-${RUN}`,
      texts: [
        { contentHash: ok.hash, chunkId: ok.chunkId, estInputTokens: 900, mode: "ingest" },
        { contentHash: bad.hash, chunkId: bad.chunkId, estInputTokens: 900, mode: "ingest" },
      ],
      promptVersion: 1,
      thinking: "default",
      projectedUsd: 0.004,
      dir,
    });
    expect((await pollJob(pool, batch, job, "default", dir)).summary).toMatchObject({ ingested: 1, failed: 1 });
    const taken = await takenHashes(pool, CHAT, 1);
    expect(taken.has(ok.hash)).toBe(true);
    expect(taken.has(bad.hash)).toBe(false);
  });
});
