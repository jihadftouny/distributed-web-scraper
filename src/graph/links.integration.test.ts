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
import { answerWithGraph } from "./answer.js";
import { buildLinkEdges, linkedChunks, linkSettings, removeLinkEdges } from "./links.js";

/**
 * Bonus 2 on the real Postgres: Phase 1's links become Page nodes and
 * LINKS_TO edges with evidence; with LINK_EDGES=on a GraphRAG answer follows
 * one hop from its sources' pages and adds the linked page's chunk; off (the
 * default) nothing changes; removed, the Page nodes and their edges go.
 */
const available = await postgresAvailable();
const RUN = randomUUID().slice(0, 8);
const SITE = `linktest${RUN}`;
const MODEL = `fake-embedding-${RUN}`;
let pool: Pool;
const embedder = new FakeEmbeddings(MODEL);
const p = (text: string): Block => ({ type: "paragraph", text });
const url = (path: string) => `https://${SITE}.example/${path}`;

async function page(path: string, title: string, text: string, links: { targetUrl: string; text: string }[]): Promise<void> {
  const blocks = [p(title), p(text)];
  const doc: CleanDocument = { site: SITE, documentKey: url(path), url: url(path), title, blocks, links, courseCode: null, contentHash: contentHash(title, blocks), crawledAt: new Date() };
  await new PgDocumentStore(pool).saveVersion(doc);
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM versions WHERE site = $1 AND document_key = $2", [SITE, url(path)]);
  await indexVersion(pool, embedder, rows[0]!.id, 1);
}

beforeAll(async () => {
  if (!available) return;
  pool = createPool(DATABASE_URL);
  await runMigrations(pool);
  await page("dept", "Department of Widgets", "The department teaches widget making. See the faculty list.", [{ targetUrl: url("faculty"), text: "faculty list" }, { targetUrl: "https://elsewhere.example/x", text: "outside" }]);
  await page("faculty", "Faculty", "The chair of the department is Dana Smith.", []);
});

afterAll(async () => {
  if (!pool) return;
  vi.unstubAllEnvs();
  await pool.query("DELETE FROM kg_node WHERE type = 'Page' AND split_part(key, ':', 1) = $1", [SITE]);
  await deleteSiteRows(pool, SITE);
  await pool.query("DELETE FROM embeddings WHERE model = $1", [MODEL]);
  await pool.query("DELETE FROM model_calls WHERE model = ANY($1::text[])", [[MODEL, "fake-chat"]]);
  await pool.end();
});

describe.runIf(available)("bonus 2: link-table edges", () => {
  it("LINK_EDGES is off unless on; 2 linked chunks by default", () => {
    expect(linkSettings({})).toEqual({ on: false, chunks: 2 });
    expect(linkSettings({ LINK_EDGES: "on", LINK_CHUNKS: "1" })).toEqual({ on: true, chunks: 1 });
    expect(() => linkSettings({ LINK_EDGES: "yes" })).toThrow(/on or off/);
  });

  it("builds a Page node per page and a LINKS_TO edge per link inside the site, with the link text as evidence; logs it", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    try {
      expect(await buildLinkEdges(pool, [SITE])).toMatchObject({ pages: 2, edges: 1, evidence: 1, skippedNoChunk: 0 });
      expect(lines.some((l) => l.includes(`[graph-links] link edges built sites=${SITE} pages=2 edges=1 evidence=1 skippedNoChunk=0`))).toBe(true);
    } finally {
      spy.mockRestore();
    }
    const { rows } = await pool.query<{ src: string; dst: string; span: string }>(
      `SELECT s.name AS src, d.name AS dst, v.span FROM kg_edge e JOIN kg_node s ON s.id = e.src_id JOIN kg_node d ON d.id = e.dst_id JOIN kg_evidence v ON v.edge_id = e.id
        WHERE e.type = 'LINKS_TO' AND split_part(s.key, ':', 1) = $1`,
      [SITE],
    );
    expect(rows).toEqual([{ src: "Department of Widgets", dst: "Faculty", span: "faculty list" }]);
    // Built twice: the same graph.
    expect(await buildLinkEdges(pool, [SITE])).toMatchObject({ pages: 2, edges: 1 });
  });

  it("one hop from a source's page gives the linked page's chunk and its fact", async () => {
    const [vector] = (await embedder.embed(["who chairs the department"])).vectors;
    const out = await linkedChunks(pool, MODEL, vector!, [{ url: url("dept"), site: SITE }], [SITE], 2);
    expect(out.map((o) => [o.chunk.url, o.fact])).toEqual([[url("faculty"), "Department of Widgets LINKS_TO Faculty"]]);
    expect(await linkedChunks(pool, MODEL, vector!, [{ url: url("dept"), site: SITE }], ["othersite"], 2)).toEqual([]);
  });

  it("a GraphRAG answer adds the linked chunk only with LINK_EDGES=on", async () => {
    const ask = () => answerWithGraph(pool, embedder, new FakeChat(), { question: "What does the Department of Widgets teach?", site: SITE, setting: 1, k: 1 });
    const off = await ask();
    expect(off.facts!.some((f) => f.includes("LINKS_TO"))).toBe(false);
    vi.stubEnv("LINK_EDGES", "on");
    const on = await ask();
    vi.unstubAllEnvs();
    const urls = on.sources.map((s) => s.url);
    expect(urls).toContain(url("faculty"));
    expect(on.facts!.some((f) => /Department of Widgets LINKS_TO Faculty \[\d+\]/.test(f))).toBe(true);
  });

  it("removed: the Page nodes and their edges are gone", async () => {
    await removeLinkEdges(pool);
    const left = await pool.query("SELECT 1 FROM kg_node WHERE type = 'Page'");
    expect(left.rowCount).toBe(0);
  });
});
