import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { deleteSiteRows } from "../../test/support/cleanup.js";
import { DATABASE_URL, postgresAvailable } from "../../test/support/services.js";
import type { Block } from "../crawler/clean.js";
import { contentHash, type CleanDocument } from "../crawler/documents.js";
import { PgDocumentStore } from "../crawler/documentStore.js";
import { FakeChat, FakeEmbeddings } from "../models/fake.js";
import { indexVersion } from "../rag/indexer.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { recheckRejections, removeAdmitted } from "./closeRecheck.js";
import { extractChunk } from "./pipeline.js";
import type { CourseCatalog } from "./resolve.js";

/**
 * Decision C6 on the real Postgres: a requirement the exact rule refused
 * (the model reworded the sentence) is admitted by the close rule with no
 * model call, written through the normal path with the page's own sentence
 * as its evidence, and taken out again by removeAdmitted, leaving the graph
 * as it was. Under GRAPH_SPAN_MATCH=exact nothing changes.
 */
const available = await postgresAvailable();
const RUN = randomUUID().slice(0, 8);
const SITE = `closetest-${RUN}`;
const MODEL = `fake-embedding-${RUN}`;
const CHAT = `fake-close-extract-${RUN}`;
const catalog: CourseCatalog = { codes: new Set(), formerly: new Map() };
const SENTENCE = "Prerequisites: CT 310 and CT 240, or permission of the instructor.";

let pool: Pool;
let chunkId: string;
const p = (text: string): Block => ({ type: "paragraph", text });

/** One exact edge, one reworded (refused by the exact rule, passing the close rule). */
const chat = new FakeChat(
  () =>
    JSON.stringify({
      nodes: [],
      edges: [
        { type: "REQUIRES", from: "CT 450", to: "CT 310", kind: "required", span: "CT 310 and CT 240" },
        { type: "REQUIRES", from: "CT 450", to: "CT 240", kind: "required", span: "Prerequisites CT 310, CT 240 or instructor permission" },
      ],
    }),
  CHAT,
);

const requires = async () =>
  (
    await pool.query<{ dst: string; span: string }>(
      `SELECT d.name AS dst, v.span FROM kg_edge e JOIN kg_node s ON s.id = e.src_id JOIN kg_node d ON d.id = e.dst_id JOIN kg_evidence v ON v.edge_id = e.id
        WHERE s.key = $1 AND e.type = 'REQUIRES' ORDER BY 1`,
      [`${SITE}:CT450`],
    )
  ).rows;

beforeAll(async () => {
  if (!available) return;
  pool = createPool(DATABASE_URL);
  await runMigrations(pool);
  const blocks = [p("CT 450 Course"), p(SENTENCE)];
  const doc: CleanDocument = { site: SITE, documentKey: "CT 450", url: `https://${SITE}.example/ct450`, title: "Course", blocks, links: [], courseCode: "CT 450", contentHash: contentHash("Course", blocks), crawledAt: new Date() };
  await new PgDocumentStore(pool).saveVersion(doc);
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM versions WHERE site = $1", [SITE]);
  await indexVersion(pool, new FakeEmbeddings(MODEL), rows[0]!.id, 1);
  chunkId = (await pool.query<{ id: string }>("SELECT id FROM chunks WHERE version_id = $1 AND setting = 1", [rows[0]!.id])).rows[0]!.id;
  // Built under the exact rule (Dec 8's graph), so the reworded edge is a stored rejection.
  vi.stubEnv("GRAPH_SPAN_MATCH", "exact");
  await extractChunk(pool, chat, chunkId, catalog);
});

afterAll(async () => {
  if (!pool) return;
  vi.unstubAllEnvs();
  await pool.query("DELETE FROM kg_close_admitted WHERE model = $1", [CHAT]);
  await deleteSiteRows(pool, SITE);
  await pool.query("DELETE FROM kg_extractions WHERE model = $1", [CHAT]);
  await pool.query("DELETE FROM embeddings WHERE model = $1", [MODEL]);
  await pool.query("DELETE FROM model_calls WHERE model = ANY($1::text[])", [[MODEL, CHAT]]);
  await pool.end();
});

describe.runIf(available)("decision C6: stored span rejections re-checked by the close rule", () => {
  it("the exact rule refused the reworded edge (today's graph)", async () => {
    expect((await requires()).map((r) => r.dst)).toEqual(["CT 310"]);
    const rej = await pool.query("SELECT 1 FROM kg_rejections WHERE chunk_id = $1 AND reason = 'span is not in the chunk'", [chunkId]);
    expect(rej.rowCount).toBe(1);
  });

  it("a dry re-check counts it and changes nothing", async () => {
    const sum = await recheckRejections(pool, { model: CHAT, promptVersion: 1, apply: false });
    expect(sum).toMatchObject({ admitted: 1, admittedEdges: 1, chunksWritten: 0 });
    expect((await requires()).map((r) => r.dst)).toEqual(["CT 310"]);
  });

  it("applied with GRAPH_SPAN_MATCH=close: admitted through the normal write, the page's sentence as its evidence; once only", async () => {
    vi.stubEnv("GRAPH_SPAN_MATCH", "close");
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    try {
      const sum = await recheckRejections(pool, { model: CHAT, promptVersion: 1, apply: true });
      expect(sum).toMatchObject({ admitted: 1, texts: 1, chunksWritten: 1 });
      expect(lines.some((l) => /\[close-recheck\] rejections re-checked by the close rule rejections=1 passSpan=1 admitted=1 admittedNodes=0 admittedEdges=1 alreadyAdmitted=0 texts=1 apply=true/.test(l))).toBe(true);
      expect(lines.some((l) => /\[close-recheck\] chunks written again with the admitted facts chunks=1 written=1/.test(l))).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(await requires()).toEqual([
      // The page's own sentence (the close rule's sentences end at "Prerequisites:").
      { dst: "CT 240", span: "CT 310 and CT 240, or permission of the instructor." },
      { dst: "CT 310", span: "CT 310 and CT 240" },
    ]);
    const again = await recheckRejections(pool, { model: CHAT, promptVersion: 1, apply: true });
    expect(again).toMatchObject({ admitted: 0, alreadyAdmitted: 1 });
  });

  it("removed again: the rows deleted and the chunk written from the cache alone, the graph as before", async () => {
    const out = await removeAdmitted(pool, { model: CHAT, promptVersion: 1 });
    expect(out).toMatchObject({ removed: 1, chunksWritten: 1 });
    expect((await requires()).map((r) => r.dst)).toEqual(["CT 310"]);
    expect(await pool.query("SELECT 1 FROM kg_node WHERE key = $1", [`${SITE}:CT240`]).then((r) => r.rowCount)).toBe(0);
    vi.unstubAllEnvs();
  });
});
