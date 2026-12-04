import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTestApi, type TestApi } from "../../test/support/api.js";
import { postgresAvailable, redisAvailable } from "../../test/support/services.js";
import { contentHash, type CleanDocument } from "../crawler/documents.js";
import { PgDocumentStore } from "../crawler/documentStore.js";

/**
 * GET /search (ADR-012) on documents saved through the crawler's own save
 * path, each test under a site of its own (filtered by `site`, deleted
 * afterwards).
 */
const available = (await redisAvailable()) && (await postgresAvailable());
let api: TestApi;
let store: PgDocumentStore;

beforeAll(async () => {
  if (!available) return;
  api = await createTestApi();
  store = new PgDocumentStore(api.pool);
});

afterAll(async () => {
  await api?.close();
});

async function save(site: string, key: string, title: string, text: string): Promise<void> {
  const blocks = [{ type: "paragraph" as const, text }];
  const document: CleanDocument = { site, documentKey: key, url: key, title, blocks, links: [], courseCode: null, contentHash: contentHash(title, blocks), crawledAt: new Date() };
  await store.saveVersion(document);
}

const search = (query: string) => request(api.app).get(`/search?${query}`).auth(api.token("viewer"), { type: "bearer" });
const keysOf = (body: { items: Array<{ documentKey: string }> }) => body.items.map((item) => item.documentKey);

describe.skipIf(!available)("GET /search: full-text search on the latest versions (ADR-012)", () => {
  it("matches words by the English rules, with a highlighted snippet", async () => {
    const site = api.newSite();
    await save(site, "https://t.test/ml", "Machine Learning", "Students learned to train neural networks on real data.");
    const res = await search(`q=learning network&site=${site}`).expect(200);
    expect(res.body).toMatchObject({ q: "learning network", site, page: 1, limit: 20, total: 1 });
    expect(res.body.items[0]).toMatchObject({ documentKey: "https://t.test/ml", title: "Machine Learning", version: 1 });
    // "learning" found "learned" and "network" found "networks": both stem to the same word.
    // (ts_headline cuts the passage at a word, so the final full stop is dropped.)
    expect(res.body.items[0].snippet).toBe("Students <mark>learned</mark> to train neural <mark>networks</mark> on real data");
  });

  it("only the latest version counts: an edited page is found by its new words, not its old ones", async () => {
    const site = api.newSite();
    await save(site, "https://t.test/page", "A course", "Taught in the autumn term.");
    await save(site, "https://t.test/page", "A course", "Taught in the spring term.");
    expect((await search(`q=autumn&site=${site}`).expect(200)).body.total).toBe(0);
    expect(keysOf((await search(`q=spring&site=${site}`).expect(200)).body)).toEqual(["https://t.test/page"]);
  });

  it("a document whose latest version is marked removed is left out", async () => {
    const site = api.newSite();
    await save(site, "https://t.test/gone", "Robotics", "Robots and sensors.");
    await save(site, "https://t.test/kept", "Robotics lab", "More robots.");
    await store.markRemoved(site, "https://t.test/gone", new Date());
    expect(keysOf((await search(`q=robots&site=${site}`).expect(200)).body)).toEqual(["https://t.test/kept"]);
  });

  it("a match in the title ranks above a match in the body", async () => {
    const site = api.newSite();
    await save(site, "https://t.test/body", "Weekly schedule", "One lecture covers compilers.");
    await save(site, "https://t.test/title", "Compilers", "Parsing and code generation.");
    const res = await search(`q=compilers&site=${site}`).expect(200);
    expect(keysOf(res.body)).toEqual(["https://t.test/title", "https://t.test/body"]);
    expect(res.body.items[0].rank).toBeGreaterThan(res.body.items[1].rank);
  });

  it("page numbers (ADR-014): every match once across the pages; past the end, no items but the total", async () => {
    const site = api.newSite();
    for (const letter of ["a", "b", "c"]) await save(site, `https://t.test/${letter}`, `Statistics ${letter}`, "Probability and statistics.");
    const page1 = await search(`q=statistics&site=${site}&limit=2&page=1`).expect(200);
    const page2 = await search(`q=statistics&site=${site}&limit=2&page=2`).expect(200);
    const page3 = await search(`q=statistics&site=${site}&limit=2&page=3`).expect(200);
    expect([page1.body.total, page2.body.total, page3.body.total]).toEqual([3, 3, 3]);
    expect(page1.body.items).toHaveLength(2);
    expect(page3.body.items).toEqual([]);
    expect(new Set([...keysOf(page1.body), ...keysOf(page2.body)])).toEqual(new Set(["https://t.test/a", "https://t.test/b", "https://t.test/c"]));
  });

  it("web-search syntax: a quoted phrase, or, and -excluded words", async () => {
    const site = api.newSite();
    await save(site, "https://t.test/deep", "Deep learning", "Deep learning with Python.");
    await save(site, "https://t.test/learning-deep", "Learning", "Learning goes deep.");
    await save(site, "https://t.test/vision", "Vision", "Computer vision.");
    expect(keysOf((await search(`q=${encodeURIComponent('"deep learning"')}&site=${site}`).expect(200)).body)).toEqual(["https://t.test/deep"]);
    expect(keysOf((await search(`q=${encodeURIComponent("deep -python")}&site=${site}`).expect(200)).body)).toEqual(["https://t.test/learning-deep"]);
    expect(new Set(keysOf((await search(`q=${encodeURIComponent("python or vision")}&site=${site}`).expect(200)).body))).toEqual(
      new Set(["https://t.test/deep", "https://t.test/vision"]),
    );
  });

  it("the page's own text can't inject markup: the only tags in a snippet are the <mark>s", async () => {
    const site = api.newSite();
    await save(site, "https://t.test/xss", "Security", 'Never trust <script>alert("input")</script> or <img src=x onerror="steal()"> in web security.');
    const { body } = await search(`q=trust&site=${site}`).expect(200);
    const snippet: string = body.items[0].snippet;
    // Postgres drops what its parser reads as a tag; snippetHtml() escapes whatever is left.
    expect(snippet).toContain("Never <mark>trust</mark>");
    expect(snippet).toContain("&quot;");
    expect(snippet.replaceAll("<mark>", "").replaceAll("</mark>", "")).not.toMatch(/[<>]/);
  });

  it("the site filter keeps other sites out", async () => {
    const one = api.newSite();
    const other = api.newSite();
    await save(one, "https://t.test/one", "Algorithms", "Sorting algorithms.");
    await save(other, "https://t.test/other", "Algorithms", "Graph algorithms.");
    expect((await search(`q=algorithms&site=${one}`).expect(200)).body.items.map((item: { site: string }) => item.site)).toEqual([one]);
  });

  it("an empty query is a 400; a query of stop words only finds nothing", async () => {
    const empty = await search("q=%20%20").expect(400);
    expect(empty.body.issues).toEqual([{ path: "q", message: "is empty" }]);
    await search("").expect(400);
    expect((await search(`q=the&site=${api.newSite()}`).expect(200)).body).toMatchObject({ total: 0, items: [] });
  });

  it("is answered by the GIN index, never by reading every row (not LIKE '%term%')", async () => {
    const client = await api.pool.connect();
    try {
      await client.query("BEGIN");
      // A handful of test rows is cheaper to read in full, so the planner would; this asks it to use an index when it can.
      await client.query("SET LOCAL enable_seqscan = off");
      const { rows } = await client.query("EXPLAIN SELECT id FROM versions WHERE search_vector @@ websearch_to_tsquery('english', 'learning')");
      const plan = rows.map((row: { "QUERY PLAN": string }) => row["QUERY PLAN"]).join("\n");
      expect(plan).toMatch(/Bitmap Index Scan on versions_search_idx/);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    const { rows } = await api.pool.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'versions_search_idx'");
    expect(rows[0].indexdef).toMatch(/USING gin \(search_vector\)/);
  });
});
