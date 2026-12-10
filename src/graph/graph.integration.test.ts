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
import { answerWithGraph } from "./answer.js";
import { extractChunk } from "./pipeline.js";
import type { CourseCatalog } from "./resolve.js";
import { bracket, neighbors, traverse } from "./retrieve.js";

/**
 * Part C end to end on the real Postgres, with fake models: extraction as
 * the job runs it (selector facts + validated LLM facts, cache, rejections
 * logged), the graph in plain tables, a multi-hop WITH RECURSIVE traversal,
 * the update rule (a new version drops an edge no page supports any more),
 * and a graph answer that returns its subgraph. The brief's worked example,
 * with codes of this file's own site.
 */
const available = await postgresAvailable();
const RUN = randomUUID().slice(0, 8);
const SITE = `graphtest-${RUN}`;
const MODEL = `fake-embedding-${RUN}`;
const CHAT = `fake-extract-${RUN}`;
const catalog: CourseCatalog = { codes: new Set(), formerly: new Map() };

let pool: Pool;
let store: PgDocumentStore;
const embedder = new FakeEmbeddings(MODEL);
const p = (text: string): Block => ({ type: "paragraph", text });

function doc(key: string, title: string, text: string): CleanDocument {
  const blocks = [p(`${key} ${title}`), p(text)];
  return { site: SITE, documentKey: key, url: `https://${SITE}.example/${encodeURIComponent(key)}`, title, blocks, links: [], courseCode: key, contentHash: contentHash(title, blocks), crawledAt: new Date() };
}

/** The fake extractor: reads the prerequisite sentences like the prompt asks, plus one item outside the ontology. */
function extractor(request: ChatRequest): string {
  const own = /THIS COURSE: (\S+ \d+)/.exec(request.prompt)?.[1];
  const edges: unknown[] = [{ type: "PREREQUISITE_OF", from: "x", to: "y", span: "Prerequisites" }];
  for (const m of request.prompt.matchAll(/Prerequisites?: ([^.]+)\./g)) {
    for (const code of m[1]!.match(/GT \d+/g) ?? []) edges.push({ type: "REQUIRES", from: own, to: code, kind: "required", span: m[0] });
  }
  const rec = /(GT \d+) is recommended/.exec(request.prompt);
  if (rec) edges.push({ type: "REQUIRES", from: own, to: rec[1], kind: "recommended", span: rec[0] });
  return JSON.stringify({ nodes: [], edges });
}

async function chunkOf(key: string, version: number): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT c.id FROM chunks c JOIN versions v ON v.id = c.version_id WHERE v.site = $1 AND v.document_key = $2 AND v.version = $3 AND c.setting = 1",
    [SITE, key, version],
  );
  return rows[0]!.id;
}

async function save(key: string, title: string, text: string): Promise<string> {
  await store.saveVersion(doc(key, title, text));
  const { rows } = await pool.query<{ id: string; version: number }>("SELECT id, version FROM versions WHERE site = $1 AND document_key = $2 ORDER BY version DESC LIMIT 1", [SITE, key]);
  await indexVersion(pool, embedder, rows[0]!.id, 1);
  return chunkOf(key, rows[0]!.version);
}

const nodeId = async (code: string) => (await pool.query<{ id: string }>("SELECT id FROM kg_node WHERE type = 'Course' AND key = $1", [`${SITE}:${code.replace(" ", "")}`])).rows[0]?.id;

beforeAll(async () => {
  if (!available) return;
  pool = createPool(DATABASE_URL);
  await runMigrations(pool);
  store = new PgDocumentStore(pool);
});

afterAll(async () => {
  if (!pool) return;
  await deleteSiteRows(pool, SITE);
  await pool.query("DELETE FROM kg_extractions WHERE model = $1", [CHAT]);
  await pool.query("DELETE FROM embeddings WHERE model = $1", [MODEL]);
  await pool.query("DELETE FROM model_calls WHERE model = ANY($1::text[])", [[MODEL, CHAT, "fake-chat"]]);
  await pool.end();
});

describe.runIf(available)("Part C: extraction, the graph, traversal and updates", () => {
  it("extracts validated facts with provenance, logs what it rejects, and never extracts the same text twice", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    const warn = vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
    try {
      const chat = new FakeChat(extractor, CHAT);
      const c450 = await save("GT 450", "Machine Learning", "Prerequisites: GT 310 and GT 240. GT 220 is recommended.");
      const c310 = await save("GT 310", "Algorithms", "Prerequisite: GT 210.");
      const first = await extractChunk(pool, chat, c450, catalog);
      expect(first).toMatchObject({ outcome: "extracted", llmFacts: 3, rejected: 1, cached: false });
      await extractChunk(pool, chat, c310, catalog);

      // Provenance: every edge has evidence with its chunk, version, URL and the sentence.
      const { rows } = await pool.query<{ type: string; dst: string; kind: string; chunk_id: string; document_version: number; source_url: string; span: string }>(
        `SELECT e.type, d.name AS dst, e.props->>'kind' AS kind, v.chunk_id, v.document_version, v.source_url, v.span
           FROM kg_edge e JOIN kg_node s ON s.id = e.src_id JOIN kg_node d ON d.id = e.dst_id JOIN kg_evidence v ON v.edge_id = e.id
          WHERE s.key = $1 AND e.type = 'REQUIRES' ORDER BY d.name`,
        [`${SITE}:GT450`],
      );
      expect(rows.map((r) => `${r.dst} ${r.kind}`)).toEqual(["GT 220 recommended", "GT 240 required", "GT 310 required"]);
      expect(rows[0]).toMatchObject({ chunk_id: c450, document_version: 1, source_url: `https://${SITE}.example/GT%20450`, span: "GT 220 is recommended" });

      // The rejected item is saved with its reason.
      const rejected = await pool.query<{ reason: string }>("SELECT reason FROM kg_rejections WHERE chunk_id = $1", [c450]);
      expect(rejected.rows.map((r) => r.reason)).toEqual(['relation "PREREQUISITE_OF" is not in the ontology']);

      // Running it again reads the cache: no second model call.
      const calls = chat.requests.length;
      expect(await extractChunk(pool, chat, c450, catalog)).toMatchObject({ cached: true, llmFacts: 3 });
      expect(chat.requests.length).toBe(calls);

      expect(lines.some((l) => /\[extract\] extraction item rejected chunkId=\d+ reason=/.test(l))).toBe(true);
      expect(lines.some((l) => /\[extract\] chunk extracted chunkId=\d+ site=graphtest-\S+ version=1 selectorFacts=2 llmFacts=3 rejected=1 cached=false/.test(l))).toBe(true);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  it("follows the prerequisite chain two hops with WITH RECURSIVE (GT 450 → GT 310 → GT 210)", async () => {
    const sub = await traverse(pool, [(await nodeId("GT 450"))!]);
    const names = new Map(sub.nodes.map((n) => [n.id, n]));
    const facts = sub.edges.map((e) => `${names.get(e.src)!.name} ${e.type} ${names.get(e.dst)!.name}`);
    expect(facts).toEqual(expect.arrayContaining(["GT 450 REQUIRES GT 310", "GT 310 REQUIRES GT 210"]));
    expect(sub.nodes.find((n) => n.name === "GT 210")!.depth).toBe(2);
    expect(sub.edges.every((e) => e.evidence !== null)).toBe(true);
  });

  it("a new version removes the old evidence and deletes the edge no page supports any more", async () => {
    const chat = new FakeChat(extractor, CHAT);
    const c450v2 = await save("GT 450", "Machine Learning", "Prerequisites: GT 310 and GT 240.");
    const result = await extractChunk(pool, chat, c450v2, catalog);
    expect(result.write).toMatchObject({ oldEvidenceRemoved: expect.any(Number) as number, edgesDeleted: 1 });
    expect(result.write!.oldEvidenceRemoved).toBeGreaterThan(0);
    expect(await nodeId("GT 220")).toBeUndefined();
    const kinds = await pool.query<{ dst: string }>(
      "SELECT d.name AS dst FROM kg_edge e JOIN kg_node s ON s.id = e.src_id JOIN kg_node d ON d.id = e.dst_id WHERE s.key = $1 AND e.type = 'REQUIRES' ORDER BY 1",
      [`${SITE}:GT450`],
    );
    expect(kinds.rows.map((r) => r.dst)).toEqual(["GT 240", "GT 310"]);
    const old = await pool.query("SELECT 1 FROM kg_evidence WHERE site = $1 AND document_key = 'GT 450' AND document_version = 1", [SITE]);
    expect(old.rowCount).toBe(0);
  });

  it("answers in graph mode from the facts and their chunks, and returns the subgraph it used", async () => {
    const chat = new FakeChat((request) => {
      expect(request.prompt).toMatch(/GT 450 \(Machine Learning\) REQUIRES GT 310 \(Algorithms\) \[kind: required\] \[\d+\]/);
      expect(request.prompt).toMatch(/GT 310 \(Algorithms\) REQUIRES GT 210 \[kind: required\] \[\d+\]/);
      return JSON.stringify({ refused: false, answer: "GT 450 needs GT 310, which needs GT 210 [1][2].", citations: [{ source: 1, snippet: "Prerequisites" }, { source: 2, snippet: "Prerequisite: GT 210." }] });
    });
    const answer = await answerWithGraph(pool, embedder, chat, { question: "What must I complete before GT 450, and what do those require?", setting: 1, k: 5, sites: [SITE] });
    expect(answer).toMatchObject({ mode: "graph", refused: false });
    expect(answer.subgraph!.edges.length).toBeGreaterThanOrEqual(2);
    expect(answer.facts!.length).toBeGreaterThanOrEqual(2);
  });

  it("gives a node's neighbourhood with each edge's sources (the graph view)", async () => {
    const id = (await nodeId("GT 310"))!;
    const sub = await neighbors(pool, id, 1);
    expect(sub!.nodes.map((n) => n.name).sort()).toEqual(expect.arrayContaining(["GT 210", "GT 310", "GT 450"]));
    expect(sub!.edges.every((e) => (e.sources ?? []).length > 0)).toBe(true);
    expect(await neighbors(pool, "999999999", 1)).toBeNull();
  });

  it("walks the bracket view: prerequisites down, unlocks up, along REQUIRES only, never turning round", async () => {
    const names = (sub: Awaited<ReturnType<typeof bracket>>) => new Map(sub!.nodes.map((n) => [n.id, n.name]));
    const requires = (sub: Awaited<ReturnType<typeof bracket>>) =>
      sub!.edges
        .filter((e) => e.type === "REQUIRES")
        .map((e) => `${names(sub).get(e.src)} > ${names(sub).get(e.dst)}`)
        .sort();
    // From the top of the chain: two hops of prerequisites.
    const top = await bracket(pool, (await nodeId("GT 450"))!, 2);
    expect(requires(top)).toEqual(expect.arrayContaining(["GT 310 > GT 210", "GT 450 > GT 310"]));
    // One hop stops after the first prerequisite.
    const oneHop = await bracket(pool, (await nodeId("GT 450"))!, 1);
    expect(requires(oneHop)).toContain("GT 450 > GT 310");
    expect(requires(oneHop)).not.toContain("GT 310 > GT 210");
    // From the bottom: what it unlocks, upwards.
    const bottom = await bracket(pool, (await nodeId("GT 210"))!, 2);
    expect(requires(bottom)).toEqual(expect.arrayContaining(["GT 310 > GT 210", "GT 450 > GT 310"]));
    // From the middle at one hop: its prerequisite and what it unlocks, and no sibling that only shares a prerequisite.
    const middle = await bracket(pool, (await nodeId("GT 310"))!, 1);
    expect(requires(middle)).toEqual(expect.arrayContaining(["GT 310 > GT 210", "GT 450 > GT 310"]));
    expect(requires(middle).every((r) => r.startsWith("GT 310 >") || r.endsWith("> GT 310"))).toBe(true);
    expect(middle!.edges.every((e) => (e.sources ?? []).length > 0)).toBe(true);
    expect(await bracket(pool, "999999999", 1)).toBeNull();
  });

  // Found in the Dec 8 eval (q18, q21): a course many others require filled the edge cap with
  // those "required by" edges, and the prerequisite chain two hops down was cut.
  it("keeps the prerequisite chain when many courses require the seed (the edge cap never cuts it)", async () => {
    const chat = new FakeChat(extractor, CHAT);
    for (let i = 0; i < 65; i++) await extractChunk(pool, chat, await save(`GT ${600 + i}`, `Topic ${i}`, "Prerequisite: GT 450."), catalog);
    const sub = await traverse(pool, [(await nodeId("GT 450"))!]);
    const names = new Map(sub.nodes.map((n) => [n.id, n.name]));
    const facts = sub.edges.map((e) => `${names.get(e.src)} ${e.type} ${names.get(e.dst)}`);
    expect(sub.edges.length).toBe(60);
    expect(facts).toEqual(expect.arrayContaining(["GT 450 REQUIRES GT 310", "GT 310 REQUIRES GT 210"]));
  });
});
