import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { RobotsCache, rulesFromRobotsTxt } from "./robots.js";

const UA = "FtounyCourseCrawler/0.1 (+https://github.com/jihadftouny/distributed-web-scraper)";
const fixture = (name: string): string => readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url), "utf8");

describe("rulesFromRobotsTxt, on the sites' real robots.txt files", () => {
  const aub = rulesFromRobotsTxt("https://www.aub.edu/robots.txt", fixture("aub-robots.txt"), UA);
  const yale = rulesFromRobotsTxt("https://catalog.yale.edu/robots.txt", fixture("yale-robots.txt"), UA);

  it("AUB: catalogue pages allowed; SharePoint system folders disallowed", () => {
    expect(aub.isAllowed("https://www.aub.edu/registrar/catalogue2026-27/ug/pages/fas.aspx")).toBe(true);
    expect(aub.isAllowed("https://www.aub.edu/_layouts/15/start.aspx")).toBe(false);
    expect(aub.isAllowed("https://www.aub.edu/search/results.aspx")).toBe(false);
  });

  it("AUB: the /*?*/ rule blocks a query followed by a slash", () => {
    expect(aub.isAllowed("https://www.aub.edu/registrar/page.aspx?next=/x")).toBe(false);
  });

  it("Yale: programs allowed; search and archive disallowed", () => {
    expect(yale.isAllowed("https://catalog.yale.edu/ycps/subjects-of-instruction/")).toBe(true);
    expect(yale.isAllowed("https://catalog.yale.edu/search/?q=ai")).toBe(false);
    expect(yale.isAllowed("https://catalog.yale.edu/archive/2024-2025/ycps/")).toBe(false);
  });

  it("refuses a URL on another host than the robots.txt it came from", () => {
    expect(yale.isAllowed("https://www.aub.edu/registrar/")).toBe(false);
  });

  it("reads a Crawl-delay when the site sets one", () => {
    const rules = rulesFromRobotsTxt("https://example.edu/robots.txt", "User-agent: *\nCrawl-delay: 3\nDisallow: /private/", UA);
    expect(rules.crawlDelayMs).toBe(3000);
    expect(aub.crawlDelayMs).toBeUndefined();
  });
});

describe("RobotsCache", () => {
  it("downloads robots.txt once per site, even when two checks start at the same time", async () => {
    const httpGet = vi.fn(async () => ({ status: 200, body: fixture("yale-robots.txt") }));
    const cache = new RobotsCache({ userAgent: UA, timeoutMs: 1000, httpGet });
    const [a, b] = await Promise.all([
      cache.isAllowed("https://catalog.yale.edu/ycps/"),
      cache.isAllowed("https://catalog.yale.edu/search/"),
    ]);
    expect([a, b]).toEqual([true, false]);
    expect(httpGet).toHaveBeenCalledTimes(1);
  });

  it("404 (Stanford has no robots.txt): every path allowed", async () => {
    const cache = new RobotsCache({ userAgent: UA, timeoutMs: 1000, httpGet: async () => ({ status: 404, body: "Not Found" }) });
    expect(await cache.isAllowed("https://explorecourses.stanford.edu/search?q=CS")).toBe(true);
  });

  it("5xx or a network error: every path disallowed", async () => {
    const serverError = new RobotsCache({ userAgent: UA, timeoutMs: 1000, httpGet: async () => ({ status: 503, body: "" }) });
    expect(await serverError.isAllowed("https://catalog.yale.edu/ycps/")).toBe(false);

    const offline = new RobotsCache({
      userAgent: UA,
      timeoutMs: 1000,
      httpGet: async () => {
        throw new Error("ECONNRESET");
      },
    });
    expect(await offline.isAllowed("https://catalog.yale.edu/ycps/")).toBe(false);
  });

  it("an unreachable robots.txt is asked for again after unreachableRetryMs; loaded rules are kept", async () => {
    let now = 0;
    let calls = 0;
    let status = 503;
    const cache = new RobotsCache({
      userAgent: UA,
      timeoutMs: 1000,
      unreachableRetryMs: 60_000,
      now: () => now,
      httpGet: async () => {
        calls++;
        return { status, body: "User-agent: *\nAllow: /\n" };
      },
    });
    expect(await cache.isAllowed("https://catalog.yale.edu/ycps/")).toBe(false);
    now = 30_000;
    expect(await cache.isAllowed("https://catalog.yale.edu/ycps/")).toBe(false); // still cached
    expect(calls).toBe(1);

    status = 200; // the site is back
    now = 61_000;
    expect(await cache.isAllowed("https://catalog.yale.edu/ycps/")).toBe(true);
    now = 3_600_000;
    expect(await cache.isAllowed("https://catalog.yale.edu/ycps/")).toBe(true);
    expect(calls).toBe(2);
  });

  it("waits its turn (rate limit) before requesting robots.txt", async () => {
    const order: string[] = [];
    const cache = new RobotsCache({
      userAgent: UA,
      timeoutMs: 1000,
      beforeRequest: async (url) => {
        order.push(`wait ${url}`);
      },
      httpGet: async (url) => {
        order.push(`get ${url}`);
        return { status: 404, body: "" };
      },
    });
    await cache.isAllowed("https://explorecourses.stanford.edu/");
    expect(order).toEqual(["wait https://explorecourses.stanford.edu/robots.txt", "get https://explorecourses.stanford.edu/robots.txt"]);
  });
});
