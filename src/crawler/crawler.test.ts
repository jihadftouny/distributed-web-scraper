import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_RETRY_POLICY } from "./backoff.js";
import { crawlOne, newCrawlStats, type CrawlContext } from "./crawler.js";
import { DryRunDocumentStore } from "./documentStore.js";
import { BrowserRenderer } from "./fetcher.js";
import { MemoryFrontier } from "./frontier.js";
import { RobotsCache } from "./robots.js";
import { testSite } from "./sites/testsite.js";
import type { PageStore } from "./store.js";
import type { CrawlMode, FetchResult } from "./types.js";

/**
 * crawlOne()'s crawl modes (ADR-018), with every service faked and the
 * network replaced by a stubbed fetch, so the request headers can be read.
 * The end-to-end proof (the test site answering 200, not 304) is in
 * versioning.integration.test.ts.
 */
const SITE_URL = "https://site.test";
const PAGE_URL = `${SITE_URL}/scenario/doc/a`;
const SAVED = { etag: '"v1"', lastModified: "Tue, 01 Dec 2026 10:00:00 GMT" };
const HTML = "<!doctype html><html><head><title>A page</title></head><body><main><h1>A page</h1><p>Some text.</p></main></body></html>";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockImplementation(async () => new Response(HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8", etag: '"v2"' } }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

/** A page store that has a saved copy of PAGE_URL, with an ETag and a Last-Modified. */
function storeWithSavedCopy(): PageStore & { savedValidators: ReturnType<typeof vi.fn>; savePage: ReturnType<typeof vi.fn> } {
  return {
    savePage: vi.fn(async () => {}),
    savedValidators: vi.fn(async () => SAVED),
    loadPage: vi.fn(async (): Promise<FetchResult | null> => null),
  };
}

function context(mode: CrawlMode, store: PageStore): CrawlContext {
  return {
    site: testSite(SITE_URL, 0),
    mode,
    userAgent: "crawler-test",
    frontier: new MemoryFrontier({ maxPages: 10, maxDepth: 0 }),
    // No robots.txt on the fake site (404): every path allowed.
    robots: new RobotsCache({ userAgent: "crawler-test", timeoutMs: 1_000, httpGet: async () => ({ status: 404, body: "" }) }),
    limiter: { waitTurn: async () => 0, pauseHost: async () => {} },
    retryPolicy: DEFAULT_RETRY_POLICY,
    renderer: new BrowserRenderer("crawler-test"), // never started: the site is static
    store,
    documents: new DryRunDocumentStore(),
    stats: newCrawlStats(),
  };
}

/** The headers of the one request crawlOne sent for the page. */
function pageRequestHeaders(): Record<string, string> {
  const calls = fetchMock.mock.calls.filter(([url]) => String(url) === PAGE_URL);
  expect(calls).toHaveLength(1);
  return (calls[0]![1]?.headers ?? {}) as Record<string, string>;
}

describe("crawlOne: the crawl mode decides whether the saved ETag / Last-Modified go out (ADR-018)", () => {
  it("incremental (the default): the saved copy's ETag and Last-Modified are sent back", async () => {
    const store = storeWithSavedCopy();
    await crawlOne({ url: PAGE_URL, depth: 0 }, context("incremental", store));

    expect(store.savedValidators).toHaveBeenCalledWith(PAGE_URL);
    expect(pageRequestHeaders()).toMatchObject({ "if-none-match": SAVED.etag, "if-modified-since": SAVED.lastModified });
  });

  it("full: neither header is sent, the saved copy isn't even looked up, and the page is downloaded and saved again", async () => {
    const store = storeWithSavedCopy();
    const ctx = context("full", store);
    await crawlOne({ url: PAGE_URL, depth: 0 }, ctx);

    expect(store.savedValidators).not.toHaveBeenCalled();
    const headers = pageRequestHeaders();
    expect(headers).not.toHaveProperty("if-none-match");
    expect(headers).not.toHaveProperty("if-modified-since");
    expect(headers).toMatchObject({ "user-agent": "crawler-test" });
    expect(store.savePage).toHaveBeenCalledWith("testsite", expect.objectContaining({ requestedUrl: PAGE_URL, status: 200 }));
    expect(ctx.stats).toMatchObject({ fetched: 1, saved: 1, notModified: 0 });
  });
});
