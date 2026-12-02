import { describe, expect, it } from "vitest";

import { ago, headingTag, listItems, pageCount, pageWindow, percent, progressText, shortHash } from "./format";

describe("format", () => {
  it("percent: whole percent, 0 before anything is admitted", () => {
    expect(percent(5, 20)).toBe(25);
    expect(percent(1, 3)).toBe(33);
    expect(percent(0, 0)).toBe(0);
  });

  it("progressText: done and failed out of admitted, pending only while there is some", () => {
    expect(progressText({ admitted: 20, done: 12, failed: 1, pending: 7, finished: false })).toBe("12 done, 1 failed of 20 admitted (7 pending)");
    expect(progressText({ admitted: 20, done: 19, failed: 1, pending: 0, finished: true })).toBe("19 done, 1 failed of 20 admitted");
  });

  it("ago: seconds, minutes, hours, days", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    expect(ago("2026-12-02T12:00:00Z", now)).toBe("just now");
    expect(ago("2026-12-02T11:59:48Z", now)).toBe("12 s ago");
    expect(ago("2026-12-02T11:57:00Z", now)).toBe("3 min ago");
    expect(ago("2026-12-02T10:00:00Z", now)).toBe("2 h ago");
    expect(ago("2026-11-28T12:00:00Z", now)).toBe("4 d ago");
  });

  it("pageCount and pageWindow: search's page numbers, the current one in the middle when it can be", () => {
    expect(pageCount(0, 10)).toBe(1);
    expect(pageCount(31, 10)).toBe(4);
    expect(pageWindow(1, 20)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(7, 20)).toEqual([5, 6, 7, 8, 9]);
    expect(pageWindow(20, 20)).toEqual([16, 17, 18, 19, 20]);
    expect(pageWindow(2, 3)).toEqual([1, 2, 3]);
  });

  it("headingTag: one level below the page's own <h1>, never past <h6>", () => {
    expect(headingTag(1)).toBe("h2");
    expect(headingTag(3)).toBe("h4");
    expect(headingTag(6)).toBe("h6");
    expect(headingTag(null)).toBe("h3");
  });

  it("listItems: one item per line, blank lines dropped", () => {
    expect(listItems("CS 106A\n\n  CS 106B \n")).toEqual(["CS 106A", "CS 106B"]);
  });

  it("shortHash: the first 12 characters, or none", () => {
    expect(shortHash("0123456789abcdef0123")).toBe("0123456789ab");
    expect(shortHash(null)).toBe("none");
  });
});
