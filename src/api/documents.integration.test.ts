import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTestApi, type TestApi } from "../../test/support/api.js";
import { postgresAvailable, redisAvailable } from "../../test/support/services.js";
import type { Block } from "../crawler/clean.js";
import { contentHash, type CleanDocument } from "../crawler/documents.js";
import { PgDocumentStore } from "../crawler/documentStore.js";
import { PgPageStore } from "../crawler/store.js";
import { encodeDocumentId } from "./documentId.js";

/**
 * The documents, their versions and the raw pages over HTTP, on rows written
 * by the crawler's own stores (the save path the workers use). Every test
 * writes under a site of its own, deleted afterwards.
 */
const available = (await redisAvailable()) && (await postgresAvailable());
let api: TestApi;
let store: PgDocumentStore;
let pages: PgPageStore;

beforeAll(async () => {
  if (!available) return;
  api = await createTestApi();
  store = new PgDocumentStore(api.pool);
  pages = new PgPageStore(api.pool);
});

afterAll(async () => {
  await api?.close();
});

function doc(site: string, key: string, blocks: Block[], extra: Partial<CleanDocument> = {}): CleanDocument {
  const title = extra.title ?? `Title of ${key}`;
  return { site, documentKey: key, url: key, title, blocks, links: [], courseCode: null, contentHash: contentHash(title, blocks), crawledAt: new Date(), ...extra };
}

const get = (path: string) => request(api.app).get(path).auth(api.token("viewer"), { type: "bearer" });

describe.skipIf(!available)("GET /documents: keyset paging (ADR-014)", () => {
  it("walks every document once, in (site, key) order, each at its latest version, page after page", async () => {
    const site = api.newSite();
    const keys = ["https://t.test/a", "https://t.test/b", "https://t.test/c", "https://t.test/d", "https://t.test/e"];
    for (const key of keys) await store.saveVersion(doc(site, key, [{ type: "paragraph", text: `About ${key}` }]));
    await store.saveVersion(doc(site, keys[1]!, [{ type: "paragraph", text: "Changed" }])); // b gets version 2

    const seen: Array<{ key: string; version: number }> = [];
    let after: string | null = null;
    let requests = 0;
    do {
      // Typed: `after` is read from the answer inside the loop that builds the next request.
      const res: request.Response = await get(`/documents?site=${site}&limit=2${after ? `&after=${after}` : ""}`).expect(200);
      requests++;
      expect(res.body.items.length).toBeLessThanOrEqual(2);
      seen.push(...res.body.items.map((item: { documentKey: string; version: number }) => ({ key: item.documentKey, version: item.version })));
      after = res.body.nextAfter;
    } while (after !== null);

    expect(requests).toBe(3); // 2 + 2 + 1
    expect(seen).toEqual(keys.map((key) => ({ key, version: key === keys[1] ? 2 : 1 })));
  });

  it("a document saved between two pages doesn't make another one repeat or go missing", async () => {
    const site = api.newSite();
    for (const key of ["https://t.test/b", "https://t.test/d"]) await store.saveVersion(doc(site, key, [{ type: "paragraph", text: key }]));
    const first = await get(`/documents?site=${site}&limit=1`).expect(200);
    expect(first.body.items.map((item: { documentKey: string }) => item.documentKey)).toEqual(["https://t.test/b"]);

    await store.saveVersion(doc(site, "https://t.test/a", [{ type: "paragraph", text: "new, sorts first" }]));
    const rest = await get(`/documents?site=${site}&limit=10&after=${first.body.nextAfter}`).expect(200);
    expect(rest.body.items.map((item: { documentKey: string }) => item.documentKey)).toEqual(["https://t.test/d"]);
    expect(rest.body.nextAfter).toBeNull();
  });

  it("filters by removed (the latest version is a removal marker)", async () => {
    const site = api.newSite();
    await store.saveVersion(doc(site, "https://t.test/kept", [{ type: "paragraph", text: "Kept" }]));
    await store.saveVersion(doc(site, "https://t.test/gone", [{ type: "paragraph", text: "Gone" }]));
    await store.markRemoved(site, "https://t.test/gone", new Date());

    const removed = await get(`/documents?site=${site}&removed=true`).expect(200);
    expect(removed.body.items).toEqual([expect.objectContaining({ documentKey: "https://t.test/gone", version: 2, removed: true })]);
    const current = await get(`/documents?site=${site}&removed=false`).expect(200);
    expect(current.body.items).toEqual([expect.objectContaining({ documentKey: "https://t.test/kept", version: 1, removed: false })]);
  });

  it("refuses a bad limit, a bad removed flag and an `after` it didn't make (400, naming the field)", async () => {
    const tooMany = await get("/documents?limit=1000").expect(400);
    expect(tooMany.body.issues).toEqual([expect.objectContaining({ path: "limit" })]);
    expect((await get("/documents?removed=yes").expect(400)).body.issues).toEqual([expect.objectContaining({ path: "removed" })]);
    expect((await get("/documents?after=nope!").expect(400)).body.issues).toEqual([expect.objectContaining({ path: "after" })]);
  });
});

describe.skipIf(!available)("GET /documents/{id}, its versions, and the raw page", () => {
  it("the latest version with its blocks (a table as rows and columns) and links, its source URL and its raw page", async () => {
    const site = api.newSite();
    const url = `https://t.test/${site}/plan`;
    await pages.savePage(site, {
      requestedUrl: url,
      finalUrl: url,
      status: 200,
      contentType: "text/html",
      etag: '"v1"',
      lastModified: null,
      retryAfter: null,
      body: "<html><body><h1>Plan</h1></body></html>",
      fetchedAt: new Date("2026-12-02T09:00:00Z"),
      durationMs: 42,
      mode: "static",
      redirects: 0,
    });
    const table: Block = { type: "table", text: "Course | Credits\nCMPS 201 | 3", header: ["Course", "Credits"], rows: [["CMPS 201", "3"]] };
    await store.saveVersion(doc(site, url, [{ type: "heading", level: 1, text: "Plan" }], { links: [{ targetUrl: "https://t.test/x", text: "X" }] }));
    await store.saveVersion(doc(site, url, [{ type: "heading", level: 1, text: "Plan" }, table], { links: [{ targetUrl: "https://t.test/y", text: "Y" }] }));

    const id = encodeDocumentId(site, url);
    const latest = await get(`/documents/${id}`).expect(200);
    expect(latest.body).toMatchObject({ id, site, documentKey: url, url, version: 2, latestVersion: 2, removed: false, title: `Title of ${url}` });
    expect(latest.body.blocks).toEqual([
      { type: "heading", level: 1, text: "Plan", header: null, rows: null },
      { type: "table", level: null, text: table.text, header: ["Course", "Credits"], rows: [["CMPS 201", "3"]] },
    ]);
    expect(latest.body.links).toEqual([{ targetUrl: "https://t.test/y", text: "Y" }]);

    // An older version, by number: its own blocks and links.
    const v1 = await get(`/documents/${id}?version=1`).expect(200);
    expect(v1.body).toMatchObject({ version: 1, latestVersion: 2, links: [{ targetUrl: "https://t.test/x", text: "X" }] });
    expect(v1.body.blocks).toHaveLength(1);

    const history = await get(`/documents/${id}/versions`).expect(200);
    expect(history.body).toMatchObject({ id, site, documentKey: url });
    expect(history.body.versions.map((v: { version: number; blockCount: number }) => [v.version, v.blockCount])).toEqual([
      [2, 2],
      [1, 1],
    ]);

    // The raw page it was read from: HTML and fetch details, as JSON.
    const raw = await get(`/pages/${latest.body.pageId}/raw`).expect(200);
    expect(raw.headers["content-type"]).toMatch(/^application\/json/);
    expect(raw.body).toMatchObject({ url, site, statusCode: 200, etag: '"v1"', durationMs: 42, renderMode: "static", html: "<html><body><h1>Plan</h1></body></html>" });
  });

  it("a removed document: its latest version is the marker (no blocks), the history keeps the old one", async () => {
    const site = api.newSite();
    const url = "https://t.test/removed";
    await store.saveVersion(doc(site, url, [{ type: "paragraph", text: "Was here" }]));
    await store.markRemoved(site, url, new Date());
    const id = encodeDocumentId(site, url);
    const latest = await get(`/documents/${id}`).expect(200);
    expect(latest.body).toMatchObject({ version: 2, removed: true, contentHash: null, blocks: [], links: [] });
    const history = await get(`/documents/${id}/versions`).expect(200);
    expect(history.body.versions.map((v: { removed: boolean }) => v.removed)).toEqual([true, false]);
  });

  it("404 for a document, a version or a page that doesn't exist, and for an id this API didn't make", async () => {
    const id = encodeDocumentId(api.newSite(), "https://t.test/never");
    await get(`/documents/${id}`).expect(404);
    await get(`/documents/${id}/versions`).expect(404);
    await get("/documents/not-an-id").expect(404);
    await get("/pages/999999999/raw").expect(404);
    await get("/pages/abc/raw").expect(400);

    const site = api.newSite();
    await store.saveVersion(doc(site, "https://t.test/one", [{ type: "paragraph", text: "One" }]));
    const missingVersion = await get(`/documents/${encodeDocumentId(site, "https://t.test/one")}?version=7`).expect(404);
    expect(missingVersion.body).toEqual({ error: "no version 7 of this document" });
  });
});
