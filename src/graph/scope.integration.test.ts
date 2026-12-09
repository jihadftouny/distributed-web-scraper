import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { deleteSiteRows } from "../../test/support/cleanup.js";
import { DATABASE_URL, postgresAvailable } from "../../test/support/services.js";
import { contentHash, type CleanDocument } from "../crawler/documents.js";
import { PgDocumentStore } from "../crawler/documentStore.js";
import { FakeChat, FakeEmbeddings } from "../models/fake.js";
import { indexVersion } from "../rag/indexer.js";
import { createPool, runMigrations, type Pool } from "../shared/db.js";
import { answerWithGraph } from "./answer.js";
import { courseRef, type Fact, type NodeRef } from "./facts.js";
import { topicKey } from "./ontology.js";
import { loadChunkContext } from "./pipeline.js";
import type { CourseCatalog } from "./resolve.js";
import { traverse } from "./retrieve.js";
import { writeChunkFacts } from "./store.js";

/**
 * The scope bug (Dec 9, 2026; ADR-026 point 3: a question that names one
 * university searches only that university). In GraphRAG mode the AUB-only
 * questions q05 and q22 got Yale and Stanford facts: a topic named in the
 * question ("computer science", "data science") became a seed, a topic
 * belongs to no site, and the walk stepped from it onto every site's
 * courses. Two sites of this file's own share one topic here; a question
 * scoped to one of them must get facts from that one only.
 */
const available = await postgresAvailable();
const RUN = randomUUID().slice(0, 8);
const SITE_A = `scopea-${RUN}`;
const SITE_B = `scopeb-${RUN}`;
const MODEL = `fake-embedding-${RUN}`;
const TOPIC = `robotics${RUN}`;
const catalog: CourseCatalog = { codes: new Set(), formerly: new Map() };

let pool: Pool;
const embedder = new FakeEmbeddings(MODEL);

async function course(site: string, code: string, title: string): Promise<void> {
  const blocks = [{ type: "paragraph" as const, text: `${code} ${title}` }, { type: "paragraph" as const, text: `An introduction to ${TOPIC}.` }];
  const doc: CleanDocument = { site, documentKey: code, url: `https://${site}.example/${encodeURIComponent(code)}`, title, blocks, links: [], courseCode: code, contentHash: contentHash(title, blocks), crawledAt: new Date() };
  await new PgDocumentStore(pool).saveVersion(doc);
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM versions WHERE site = $1 AND document_key = $2", [site, code]);
  await indexVersion(pool, embedder, rows[0]!.id, 1);
  const chunk = await pool.query<{ id: string }>("SELECT id FROM chunks WHERE version_id = $1 AND setting = 1", [rows[0]!.id]);
  const loaded = (await loadChunkContext(pool, chunk.rows[0]!.id))!;
  const topic: NodeRef = { type: "Topic", key: topicKey(TOPIC), name: TOPIC, alias: TOPIC };
  const facts: Fact[] = [{ kind: "edge", type: "COVERS", from: courseRef(site, code, title), to: topic, props: {}, span: `An introduction to ${TOPIC}.`, method: "llm" }];
  await writeChunkFacts(pool, loaded.ctx, facts, catalog);
}

beforeAll(async () => {
  if (!available) return;
  pool = createPool(DATABASE_URL);
  await runMigrations(pool);
  await course(SITE_A, "SA 101", "Robots One");
  await course(SITE_B, "SB 202", "Robots Two");
});

afterAll(async () => {
  if (!pool) return;
  await deleteSiteRows(pool, SITE_A);
  await deleteSiteRows(pool, SITE_B);
  await pool.query("DELETE FROM embeddings WHERE model = $1", [MODEL]);
  await pool.query("DELETE FROM model_calls WHERE model = ANY($1::text[])", [[MODEL, "fake-chat"]]);
  await pool.end();
});

const topicId = async () => (await pool.query<{ id: string }>("SELECT id FROM kg_node WHERE type = 'Topic' AND key = $1", [topicKey(TOPIC)])).rows[0]!.id;

describe.runIf(available)("graph retrieval keeps to the question's sites (the scope fix)", () => {
  it("without a scope the walk from a shared topic reaches both sites (the graph view, unchanged)", async () => {
    const sub = await traverse(pool, [await topicId()]);
    expect(sub.nodes.map((n) => n.name).sort()).toEqual(expect.arrayContaining(["SA 101", "SB 202"]));
  });

  it("scoped to one site, the walk from the topic stays on that site, and says so in its log line", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    try {
      const sub = await traverse(pool, [await topicId()], [SITE_A]);
      expect(sub.nodes.map((n) => n.name)).toContain("SA 101");
      expect(sub.nodes.map((n) => n.name)).not.toContain("SB 202");
      expect(lines.some((l) => l.includes(`[graph-retrieve] traversed seeds=1 sites=${SITE_A} edges=1`))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("a GraphRAG answer scoped to one site gets no fact, fact chunk or subgraph node from the other", async () => {
    let prompt = "";
    const chat = new FakeChat((request) => {
      prompt = request.prompt;
      return JSON.stringify({ refused: false, answer: "SA 101 covers it [1].", citations: [{ source: 1, snippet: "SA 101" }] });
    });
    const answer = await answerWithGraph(pool, embedder, chat, { question: `Which courses cover ${TOPIC}?`, site: SITE_A, setting: 1, k: 8 });
    expect(answer.facts!.some((f) => f.includes("SA 101"))).toBe(true);
    expect(answer.facts!.some((f) => f.includes("SB 202"))).toBe(false);
    expect(prompt).not.toContain("SB 202");
    expect(answer.sources.every((s) => s.site === SITE_A)).toBe(true);
    expect(answer.subgraph!.nodes.some((n) => n.key.startsWith(`${SITE_B}:`))).toBe(false);
  });
});
