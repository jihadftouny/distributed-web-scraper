import { describe, expect, it } from "vitest";

import { classifyUrls } from "./crawlQueue.js";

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
