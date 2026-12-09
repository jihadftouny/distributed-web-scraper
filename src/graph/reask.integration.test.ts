import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { deleteSiteRows } from "../../test/support/cleanup.js";
import { DATABASE_URL, postgresAvailable } from "../../test/support/services.js";
import type { Block } from "../crawler/clean.js";
import { contentHash, type CleanDocument } from "../crawler/documents.js";
import { PgDocumentStore } from "../crawler/documentStore.js";
import { FakeChat, FakeEmbeddings } from "../models/fake.js";
import type { ChatRequest } from "../models/types.js";
import { indexVersion } from "../rag/indexer.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { extractChunk } from "./pipeline.js";
import { jsonFailures, reaskJsonFailure } from "./reask.js";
import type { CourseCatalog } from "./resolve.js";

/**
 * The re-ask exception (ADR-027) on the real Postgres, with a fake model: a
 * text stored as a JSON failure is asked once more and lands in the cache and
 * the graph like any other answer, with the old failure and the new result
 * recorded; a text with a good extraction is never asked; a re-asked text is
 * never asked a third time.
 */
const available = await postgresAvailable();
const RUN = randomUUID().slice(0, 8);
const SITE = `reasktest-${RUN}`;
const MODEL = `fake-embedding-${RUN}`;
const CHAT = `fake-reask-extract-${RUN}`;
const catalog: CourseCatalog = { codes: new Set(), formerly: new Map() };

let pool: Pool;
let store: PgDocumentStore;
const p = (text: string): Block => ({ type: "paragraph", text });

/** A good reply: one REQUIRES edge per code in the prerequisite sentence. */
function good(request: ChatRequest): string {
  const own = /THIS COURSE: (\S+ \d+)/.exec(request.prompt)?.[1];
  const edges: unknown[] = [];
  for (const m of request.prompt.matchAll(/Prerequisites?: ([^.]+)\./g)) {
    for (const code of m[1]!.match(/RQ \d+/g) ?? []) edges.push({ type: "REQUIRES", from: own, to: code, kind: "required", span: m[0] });
  }
  return JSON.stringify({ nodes: [{ type: "Topic", name: "graphs", span: "graphs" }], edges });
}

/** The batch's habit: one key left unquoted. */
const bareKey = (request: ChatRequest) => good(request).replace('"span":', "span:");

async function save(key: string, text: string): Promise<{ chunkId: string; hash: string }> {
  const blocks = [p(`${key} Course`), p(text)];
  const doc: CleanDocument = { site: SITE, documentKey: key, url: `https://${SITE}.example/${encodeURIComponent(key)}`, title: "Course", blocks, links: [], courseCode: key, contentHash: contentHash("Course", blocks), crawledAt: new Date() };
  await store.saveVersion(doc);
  const { rows: v } = await pool.query<{ id: string }>("SELECT id FROM versions WHERE site = $1 AND document_key = $2 ORDER BY version DESC LIMIT 1", [SITE, key]);
  await indexVersion(pool, new FakeEmbeddings(MODEL), v[0]!.id, 1);
  const { rows } = await pool.query<{ id: string; content_hash: string }>("SELECT id, content_hash FROM chunks WHERE version_id = $1 AND setting = 1", [v[0]!.id]);
  return { chunkId: rows[0]!.id, hash: rows[0]!.content_hash };
}

const requiresEvidence = async (chunkId: string) =>
  Number(
    (await pool.query<{ n: string }>("SELECT count(*) AS n FROM kg_evidence v JOIN kg_edge e ON e.id = v.edge_id WHERE v.chunk_id = $1 AND e.type = 'REQUIRES'", [chunkId])).rows[0]!.n,
  );

beforeAll(async () => {
  if (!available) return;
  pool = createPool(DATABASE_URL);
  await runMigrations(pool);
  store = new PgDocumentStore(pool);
});

afterAll(async () => {
  if (!pool) return;
  await pool.query("DELETE FROM kg_reasks WHERE model = $1", [CHAT]);
  await pool.query("DELETE FROM kg_node WHERE key LIKE $1", [`${SITE}:%`]);
  await deleteSiteRows(pool, SITE);
  await pool.query("DELETE FROM kg_extractions WHERE model = $1", [CHAT]);
  await pool.query("DELETE FROM kg_rejections WHERE model = $1", [CHAT]);
  await pool.query("DELETE FROM embeddings WHERE model = $1", [MODEL]);
  await pool.query("DELETE FROM model_calls WHERE model = ANY($1::text[])", [[MODEL, CHAT]]);
  await pool.end();
});

describe.runIf(available)("re-asking a stored JSON failure", () => {
  it("asks a JSON failure once, stores the new answer like any other, records old and new, and never asks a good text", async () => {
    const bad = await save("RQ 450", "Prerequisites: RQ 310 and RQ 240. It covers graphs.");
    const fine = await save("RQ 460", "Prerequisite: RQ 450. It covers graphs.");

    // The first pass: one reply with a bare key (a JSON failure), one good reply.
    await extractChunk(pool, new FakeChat(bareKey, CHAT), bad.chunkId, catalog);
    await extractChunk(pool, new FakeChat(good, CHAT), fine.chunkId, catalog);
    expect(await requiresEvidence(bad.chunkId)).toBe(0);
    const failures = await jsonFailures(pool, CHAT, 1);
    expect(failures.map((f) => f.contentHash)).toEqual([bad.hash]);
    expect(failures[0]!.oldReply).toContain("span:");

    // The re-ask: the same request, a good reply this time.
    const chat = new FakeChat(good, CHAT);
    const logged = vi.spyOn(console, "log");
    const r = await reaskJsonFailure(pool, chat, failures[0]!, 1);
    const lines = logged.mock.calls.map((c) => String(c[0]));
    logged.mockRestore();
    expect(r).toMatchObject({ outcome: "reasked", jsonOk: true, chunksWritten: 1 });
    expect(chat.requests).toHaveLength(1);
    expect(lines.some((l) => l.includes("re-asked a JSON failure") && l.includes("jsonOk=true") && l.includes("oldReason="))).toBe(true);
    const cache = await pool.query<{ facts: number }>("SELECT jsonb_array_length(result) AS facts FROM kg_extractions WHERE content_hash = $1 AND model = $2", [bad.hash, CHAT]);
    expect(cache.rows).toEqual([{ facts: 3 }]);
    expect(await requiresEvidence(bad.chunkId)).toBe(2);
    const record = await pool.query("SELECT old_reason, new_json_ok, new_facts, new_rejected FROM kg_reasks WHERE content_hash = $1 AND model = $2", [bad.hash, CHAT]);
    expect(record.rows).toEqual([{ old_reason: "the reply is not a JSON object with nodes and edges", new_json_ok: true, new_facts: 3, new_rejected: 0 }]);
    expect(Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM model_calls WHERE model = $1 AND purpose = 'extract-reask'", [CHAT])).rows[0]!.n)).toBe(1);

    // Nothing is left to ask; a good text and a re-asked text are refused without a call.
    expect(await jsonFailures(pool, CHAT, 1)).toEqual([]);
    const again = await reaskJsonFailure(pool, chat, failures[0]!, 1);
    const good2 = await reaskJsonFailure(pool, chat, { contentHash: fine.hash, chunkId: fine.chunkId, oldReason: "x", oldReply: null }, 1);
    expect([again.outcome, good2.outcome]).toEqual(["refused", "refused"]);
    expect(chat.requests).toHaveLength(1);
  });

  it("records a re-ask that fails again, and never asks that text a third time", async () => {
    const t = await save("RQ 470", "Prerequisite: RQ 460. It covers graphs.");
    await extractChunk(pool, new FakeChat(bareKey, CHAT), t.chunkId, catalog);
    const [failure] = (await jsonFailures(pool, CHAT, 1)).filter((f) => f.contentHash === t.hash);
    const chat = new FakeChat(bareKey, CHAT);
    expect(await reaskJsonFailure(pool, chat, failure!, 1)).toMatchObject({ outcome: "reasked", jsonOk: false, facts: 0 });
    expect((await jsonFailures(pool, CHAT, 1)).some((f) => f.contentHash === t.hash)).toBe(false);
    expect((await reaskJsonFailure(pool, chat, failure!, 1)).outcome).toBe("refused");
    expect(chat.requests).toHaveLength(1);
  });

  it("from Dec 8 every extraction asks with the response schema, and a pretty-printed bare-key reply is repaired, stored and counted (ADR-028)", async () => {
    const t = await save("RQ 480", "Prerequisite: RQ 470. It covers graphs.");
    const chat = new FakeChat((r) => JSON.stringify(JSON.parse(good(r)), null, 2).replace('"span":', "span:"), CHAT);
    const r = await extractChunk(pool, chat, t.chunkId, catalog);
    expect(chat.requests[0]!.schema).toBeDefined();
    expect(r.llmFacts).toBe(2);
    const row = await pool.query("SELECT response_schema, repaired_keys, rejected FROM kg_extractions WHERE content_hash = $1 AND model = $2", [t.hash, CHAT]);
    expect(row.rows).toEqual([{ response_schema: true, repaired_keys: 1, rejected: 0 }]);
    expect(await requiresEvidence(t.chunkId)).toBe(1);
  });
});
