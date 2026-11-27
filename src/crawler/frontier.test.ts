import { describe, expect, it } from "vitest";

import { MemoryFrontier } from "./frontier.js";

describe("MemoryFrontier", () => {
  it("addIfNew is true the first time and false after, in one call", async () => {
    const frontier = new MemoryFrontier({ maxDepth: 2, maxPages: 10 });
    expect(await frontier.addIfNew("https://catalog.yale.edu/ycps/", 0)).toBe(true);
    expect(await frontier.addIfNew("https://catalog.yale.edu/ycps/", 1)).toBe(false);
  });

  it("two callers racing on the same URL: exactly one wins", async () => {
    const frontier = new MemoryFrontier({ maxDepth: 2, maxPages: 10 });
    const results = await Promise.all([
      frontier.addIfNew("https://catalog.yale.edu/ycps/", 1),
      frontier.addIfNew("https://catalog.yale.edu/ycps/", 1),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("refuses URLs deeper than maxDepth, without marking them seen", async () => {
    const frontier = new MemoryFrontier({ maxDepth: 1, maxPages: 10 });
    expect(await frontier.addIfNew("https://example.edu/deep", 2)).toBe(false);
    expect(await frontier.addIfNew("https://example.edu/deep", 1)).toBe(true);
  });

  it("hands out URLs breadth-first (first in, first out)", async () => {
    const frontier = new MemoryFrontier({ maxDepth: 3, maxPages: 10 });
    await frontier.addIfNew("https://example.edu/", 0);
    await frontier.addIfNew("https://example.edu/a", 1);
    await frontier.addIfNew("https://example.edu/a/x", 2);
    expect((await frontier.next())?.url).toBe("https://example.edu/");
    expect((await frontier.next())?.url).toBe("https://example.edu/a");
    expect((await frontier.next())?.url).toBe("https://example.edu/a/x");
    expect(await frontier.next()).toBeNull();
  });

  it("stops handing out URLs once the page budget is used up", async () => {
    const frontier = new MemoryFrontier({ maxDepth: 3, maxPages: 2 });
    for (const path of ["a", "b", "c"]) await frontier.addIfNew(`https://example.edu/${path}`, 1);
    expect(await frontier.next()).not.toBeNull();
    expect(await frontier.next()).not.toBeNull();
    expect(await frontier.next()).toBeNull();
    expect(frontier.stats()).toEqual({ seen: 3, handedOut: 2, stillQueued: 1 });
  });
});
