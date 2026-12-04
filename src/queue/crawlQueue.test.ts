import { describe, expect, it } from "vitest";

import { classifyUrls, crawlModeOf } from "./crawlQueue.js";

describe("crawlModeOf: a crawl's mode as read back from Redis (ADR-018)", () => {
  it("incremental and full read as themselves", () => {
    expect(crawlModeOf("incremental")).toBe("incremental");
    expect(crawlModeOf("full")).toBe("full");
  });

  it("a crawl saved before modes existed has none: it was incremental", () => {
    expect(crawlModeOf(undefined)).toBe("incremental");
    expect(crawlModeOf("")).toBe("incremental");
  });

  it("anything else is treated as incremental (today's behaviour), never as full", () => {
    expect(crawlModeOf("FULL")).toBe("incremental");
  });
});

describe("classifyUrls: what became of each admitted URL (the dashboard's filter by result, ADR-015)", () => {
  it("done, failed, or still pending, sorted by URL", () => {
    expect(classifyUrls(["https://t.test/c", "https://t.test/a", "https://t.test/b"], ["https://t.test/a"], ["https://t.test/c"])).toEqual([
      { url: "https://t.test/a", result: "done" },
      { url: "https://t.test/b", result: "pending" },
      { url: "https://t.test/c", result: "failed" },
    ]);
  });

  it("a URL in both sets (failed, sent back from the dead-letter queue, then worked) is done", () => {
    expect(classifyUrls(["https://t.test/a"], ["https://t.test/a"], ["https://t.test/a"])).toEqual([{ url: "https://t.test/a", result: "done" }]);
  });

  it("nothing admitted, nothing listed", () => {
    expect(classifyUrls([], [], [])).toEqual([]);
  });
});
