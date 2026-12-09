import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import type { Job } from "bullmq";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { deleteSiteRows } from "../../test/support/cleanup.js";
import { DATABASE_URL, postgresAvailable } from "../../test/support/services.js";
import type { Block } from "../crawler/clean.js";
import { contentHash, type CleanDocument } from "../crawler/documents.js";
import { PgDocumentStore } from "../crawler/documentStore.js";
import { FakeBatch, FakeChat, FakeEmbeddings } from "../models/fake.js";
import type { ChatRequest } from "../models/types.js";
import type { ModelJobData } from "../queue/modelQueue.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { processModelJob } from "../worker/modelJobs.js";
import { type JobRow, pollJob } from "./batch.js";
import { addVersionToPending, pendingCounts, reextractPending } from "./pending.js";
import { extractChunk } from "./pipeline.js";
import type { CourseCatalog } from "./resolve.js";

/**
 * Decision C3 on the real Postgres, with fake models: a page's new version
 * removes its old facts and dead edges at once and puts its chunks on the
 * waiting list, with no model call and no extraction job; nothing is sent
 * until `reextract-pending` runs; then one batch job carries the list, and a
 * second run writes the answers into the graph and empties the list. The
 * Dec 8 behaviour (GRAPH_ON_INDEX=immediate: an extraction job per chunk)
 * is pinned too.
 */
const available = await postgresAvailable();
const RUN = randomUUID().slice(0, 8);
const SITE = `pendtest-${RUN}`;
const MODEL = `fake-embedding-${RUN}`;
const CHAT = `fake-pending-extract-${RUN}`;
const catalog: CourseCatalog = { codes: new Set(), formerly: new Map() };

let pool: Pool;
let dir: string;
const embedder = new FakeEmbeddings(MODEL);
const p = (text: string): Block => ({ type: "paragraph", text });

function extractor(request: ChatRequest): string {
  const own = /THIS COURSE: (\S+ \d+)/.exec(request.prompt)?.[1];
  const edges: unknown[] = [];
  for (const m of request.prompt.matchAll(/Prerequisites?: ([^.]+)\./g)) {
    for (const code of m[1]!.match(/PT \d+/g) ?? []) edges.push({ type: "REQUIRES", from: own, to: code, kind: "required", span: m[0] });
  }
  return JSON.stringify({ nodes: [], edges });
}

/** Saves a version and returns its id (not indexed). */
async function saveVersion(key: string, text: string): Promise<string> {
  const blocks = [p(`${key} Course`), p(text)];
  const doc: CleanDocument = { site: SITE, documentKey: key, url: `https://${SITE}.example/${encodeURIComponent(key)}`, title: "Course", blocks, links: [], courseCode: key, contentHash: contentHash("Course", blocks), crawledAt: new Date() };
  await new PgDocumentStore(pool).saveVersion(doc);
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM versions WHERE site = $1 AND document_key = $2 ORDER BY version DESC LIMIT 1", [SITE, key]);
  return rows[0]!.id;
}

const indexJob = (versionId: string) => ({ id: `index-${versionId}`, attemptsMade: 0, data: { kind: "index", versionId, setting: 1 } }) as unknown as Job<ModelJobData>;
const chunkOf = async (versionId: string) => (await pool.query<{ id: string }>("SELECT id FROM chunks WHERE version_id = $1 AND setting = 1", [versionId])).rows[0]!.id;
const requires = async (code: string) =>
  (
    await pool.query<{ dst: string }>(
      "SELECT d.name AS dst FROM kg_edge e JOIN kg_node s ON s.id = e.src_id JOIN kg_node d ON d.id = e.dst_id WHERE s.key = $1 AND e.type = 'REQUIRES' ORDER BY 1",
      [`${SITE}:${code.replace(" ", "")}`],
    )
  ).rows.map((r) => r.dst);

beforeAll(async () => {
  if (!available) return;
  pool = createPool(DATABASE_URL);
  await runMigrations(pool);
  dir = mkdtempSync(join(tmpdir(), "pending-test-"));
});

afterAll(async () => {
  if (!pool) return;
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM kg_batch_jobs WHERE model = $1", [CHAT]);
  await pool.query("DELETE FROM kg_batch_jobs WHERE id = ANY($1::bigint[])", [rows.map((r) => r.id)]);
  await deleteSiteRows(pool, SITE);
  await pool.query("DELETE FROM kg_extractions WHERE model = $1", [CHAT]);
  await pool.query("DELETE FROM embeddings WHERE model = $1", [MODEL]);
  await pool.query("DELETE FROM model_calls WHERE model = ANY($1::text[])", [[MODEL, CHAT]]);
  await pool.end();
  rmSync(dir, { recursive: true, force: true });
});

describe.runIf(available)("decision C3: a new version waits on a list, sent as one batch by hand", () => {
  it("immediate mode (the Dec 8 behaviour): the index job queues an extraction job per new chunk", async () => {
    const v1 = await saveVersion("PT 900", "Prerequisite: PT 800.");
    const queueExtraction = vi.fn((ids: string[]) => Promise.resolve(ids.length));
    await processModelJob(indexJob(v1), { pool, embedder: () => embedder, chat: () => new FakeChat(), queueExtraction });
    expect(queueExtraction).toHaveBeenCalledWith([await chunkOf(v1)]);
    expect((await pendingCounts(pool)).chunks).toBe(0);
  });

  it("pending mode: the old facts and the dead edge go at once, the new chunks wait; no model call, no job", async () => {
    const chat = new FakeChat(extractor, CHAT);
    const v1 = await saveVersion("PT 450", "Prerequisites: PT 310 and PT 220.");
    await processModelJob(indexJob(v1), { pool, embedder: () => embedder, chat: () => chat });
    await extractChunk(pool, chat, await chunkOf(v1), catalog);
    expect(await requires("PT 450")).toEqual(["PT 220", "PT 310"]);
    const callsBefore = chat.requests.length;

    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    const queueExtraction = vi.fn((ids: string[]) => Promise.resolve(ids.length));
    try {
      const v2 = await saveVersion("PT 450", "Prerequisite: PT 310.");
      await processModelJob(indexJob(v2), { pool, embedder: () => embedder, chat: () => chat, queueExtraction, addToPending: (id) => addVersionToPending(pool, id) });
      expect(queueExtraction).not.toHaveBeenCalled();
      expect(chat.requests.length).toBe(callsBefore);
      // The old version's facts are gone at once: no edge is left without a page behind it (the two
      // REQUIRES and the selector's BELONGS_TO: 3 edges deleted, until the batch reads the page again).
      expect(await requires("PT 450")).toEqual([]);
      const old = await pool.query("SELECT 1 FROM kg_evidence WHERE site = $1 AND document_key = 'PT 450' AND document_version = 1", [SITE]);
      expect(old.rowCount).toBe(0);
      // The new version's chunk waits.
      const waiting = await pool.query<{ chunk_id: string; sent_job: string | null }>("SELECT chunk_id, sent_job FROM kg_pending WHERE site = $1", [SITE]);
      expect(waiting.rows).toEqual([{ chunk_id: await chunkOf(v2), sent_job: null }]);
      expect(lines.some((l) => /\[graph-pending\] new version: old facts removed, re-read put on the waiting list versionId=\d+ oldEvidenceRemoved=\d+ edgesDeleted=3 nodesDeleted=\d+ chunksAdded=1 pagesWaiting=1 chunksWaiting=1/.test(l))).toBe(true);
      expect(lines.some((l) => /\[model-jobs\] graph re-read waits for the batch \(decision C3\) versionId=\d+ chunksAdded=1 pagesWaiting=1 threshold=off/.test(l))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("the threshold sends the list on its own only when it is set and reached", async () => {
    const send = vi.fn(() => Promise.resolve());
    const v = await saveVersion("PT 451", "Prerequisite: PT 310.");
    await processModelJob(indexJob(v), { pool, embedder: () => embedder, chat: () => new FakeChat(), addToPending: (id) => addVersionToPending(pool, id), pendingThreshold: 3, sendPending: send });
    expect(send).not.toHaveBeenCalled(); // 2 pages waiting, threshold 3
    const w = await saveVersion("PT 452", "Prerequisite: PT 310.");
    await processModelJob(indexJob(w), { pool, embedder: () => embedder, chat: () => new FakeChat(), addToPending: (id) => addVersionToPending(pool, id), pendingThreshold: 3, sendPending: send });
    expect(send).toHaveBeenCalledTimes(1);
    // Back to one page waiting for the next test.
    await pool.query("DELETE FROM kg_pending WHERE site = $1 AND document_key <> 'PT 450'", [SITE]);
  });

  it("nothing is sent until the command runs; then one batch job carries the list, and a second run writes it and empties the list", async () => {
    const batch = new FakeBatch(extractor, CHAT);
    const base = { model: CHAT, promptVersion: 1 as const, thinking: "default" as const, ratePerText: 0.00069, maxUsd: 1, dir };
    // A dry run sends nothing.
    const dry = await reextractPending(pool, { ...base, batch: null, label: `pend-dry-${RUN}` });
    expect(dry).toMatchObject({ waiting: 1, textsToSend: 1, job: null, refused: "dry run: nothing sent" });
    expect(batch.created).toBe(0);
    // Over the cap: refused, nothing sent.
    const capped = await reextractPending(pool, { ...base, batch, label: `pend-cap-${RUN}`, maxUsd: 0.0001 });
    expect(capped.refused).toMatch(/above --max-usd/);
    expect(batch.created).toBe(0);
    // The real run: one job with the one text.
    const sent = await reextractPending(pool, { ...base, batch, label: `pend-${RUN}` });
    expect(sent).toMatchObject({ textsToSend: 1, job: { display_name: `pend-${RUN}`, state: "submitted" } });
    expect(batch.created).toBe(1);
    expect((await pool.query("SELECT sent_job FROM kg_pending WHERE site = $1", [SITE])).rows).toEqual([{ sent_job: `pend-${RUN}` }]);
    // Run again before the answers: the text is in a live job, so nothing more goes out.
    const again = await reextractPending(pool, { ...base, batch, label: `pend-again-${RUN}` });
    expect(again).toMatchObject({ textsToSend: 0, alreadyInBatch: 1, job: null });
    expect(batch.created).toBe(1);
    // The answers come back (batch-poll), then the command writes them into the graph.
    const job = (await pool.query<JobRow>("SELECT * FROM kg_batch_jobs WHERE display_name = $1", [`pend-${RUN}`])).rows[0]!;
    expect((await pollJob(pool, batch, job, "default", dir)).state).toBe("ingested");
    const written = await reextractPending(pool, { ...base, batch, label: `pend-write-${RUN}` });
    expect(written).toMatchObject({ writtenFromCache: 1, textsToSend: 0 });
    expect(await requires("PT 450")).toEqual(["PT 310"]);
    expect((await pendingCounts(pool)).chunks).toBe(0);
  });
});
