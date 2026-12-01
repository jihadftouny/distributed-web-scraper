import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { browserAvailable } from "../../test/support/services.js";
import { startTestServer, type TestServer } from "../testserver/server.js";
import { admitUrl, newCrawlStats, type CrawlContext } from "./crawler.js";
import { BrowserRenderer, httpGetText, type BeforeRedirect } from "./fetcher.js";
import { RobotsCache } from "./robots.js";
import { testSite } from "./sites/testsite.js";

/**
 * ADR-007 (3): on the browser path, every redirect and every navigation the
 * page's own script starts goes through the same check as the plain fetch
 * (admitUrl: scope, then robots.txt) BEFORE the request leaves. The test site
 * records every request it receives, so "never requested" is checked on the
 * server's side, not taken from the crawler's own log.
 *
 * The site config here has no denied paths, so /__ is refused by robots.txt
 * alone (the test site's robots.txt: "Disallow: /__"), and a 127.0.0.1 address
 * is refused by the scope alone (the allowed host is localhost). Both reach the
 * same server, so a request that slipped through would be recorded.
 */
const available = await browserAvailable();
const USER_AGENT = "browser-redirect-test";

let server: TestServer;
let renderer: BrowserRenderer;

beforeAll(async () => {
  if (!available) return;
  server = await startTestServer({ pages: 20 });
  renderer = new BrowserRenderer(USER_AGENT);
});

afterAll(async () => {
  await renderer?.close();
  await server?.close();
});

/** The same function crawlOne() hands to both paths, minus the polite wait (no Redis here). Records every address it was asked about. */
function realCheck(asked: string[]): BeforeRedirect {
  const site = { ...testSite(server.url, 0), deniedPathPrefixes: [] };
  const robots = new RobotsCache({ userAgent: USER_AGENT, timeoutMs: 5_000, httpGet: httpGetText });
  const ctx = { site, robots, stats: newCrawlStats() } as unknown as CrawlContext;
  return async (target) => {
    asked.push(target);
    return admitUrl(target, ctx);
  };
}

function paths(): string[] {
  return server.requests().map((r) => r.path);
}

describe.skipIf(!available)("BrowserRenderer: every hop is checked before it leaves (ADR-007)", () => {
  it("never requests a redirect target that robots.txt disallows", async () => {
    server.reset();
    const asked: string[] = [];
    const page = await renderer.render(`${server.url}/scenario/redirect/r1?to=/__forbidden`, {
      timeoutMs: 10_000,
      beforeRedirect: realCheck(asked),
    });

    expect(asked).toEqual([`${server.url}/__forbidden`]);
    expect(paths()).not.toContain("/__forbidden");
    expect(page.status).toBe(302);
    expect(page.body).toBe("");
    expect(page.redirects).toBe(0);
    expect(page.finalUrl).toBe(`${server.url}/scenario/redirect/r1?to=/__forbidden`);
  });

  it("never requests a redirect target outside the crawl's scope", async () => {
    server.reset();
    const outside = `http://127.0.0.1:${server.port}/page/2`;
    const asked: string[] = [];
    const page = await renderer.render(`${server.url}/scenario/redirect/r2?to=${encodeURIComponent(outside)}`, {
      timeoutMs: 10_000,
      beforeRedirect: realCheck(asked),
    });

    expect(asked).toEqual([outside]);
    expect(paths()).not.toContain("/page/2");
    expect(page.status).toBe(302);
  });

  it("follows an allowed chain hop by hop, asking before each one, and reports where it ended", async () => {
    server.reset();
    const second = `/scenario/redirect/r4?to=${encodeURIComponent("/page/1")}`;
    const start = `${server.url}/scenario/redirect/r3?to=${encodeURIComponent(second)}`;
    const asked: string[] = [];
    const page = await renderer.render(start, { timeoutMs: 10_000, beforeRedirect: realCheck(asked) });

    expect(asked).toEqual([`${server.url}${second}`, `${server.url}/page/1`]);
    expect(page.status).toBe(200);
    expect(page.redirects).toBe(2);
    expect(page.finalUrl).toBe(`${server.url}/page/1`);
    expect(page.body).toContain("Test page 1");
    // Each hop reached the site exactly once.
    expect(paths().filter((p) => p === "/page/1")).toHaveLength(1);
  });

  it("lets an allowed navigation the page's own script starts go through (like Stanford's wrapper reloading itself)", async () => {
    server.reset();
    const asked: string[] = [];
    const page = await renderer.render(`${server.url}/scenario/script-nav/s2?to=/page/3`, {
      timeoutMs: 10_000,
      waitForSelector: "h1",
      beforeRedirect: realCheck(asked),
    });

    expect(asked).toEqual([`${server.url}/page/3`]);
    expect(paths().filter((p) => p === "/page/3")).toHaveLength(1);
    expect(page.status).toBe(200);
    expect(page.finalUrl).toBe(`${server.url}/page/3`);
    expect(page.body).toContain("Test page 3");
  });

  it("checks a navigation the page's own script starts, and keeps the page it was on", async () => {
    server.reset();
    const asked: string[] = [];
    const page = await renderer.render(`${server.url}/scenario/script-nav/s1?to=/__from-script`, {
      timeoutMs: 10_000,
      waitForSelector: "#ready",
      beforeRedirect: realCheck(asked),
    });

    expect(asked).toEqual([`${server.url}/__from-script`]);
    expect(paths()).not.toContain("/__from-script");
    expect(page.status).toBe(200);
    expect(page.body).toContain("The page before the script's navigation");
  });
});
