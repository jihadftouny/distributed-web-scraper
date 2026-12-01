import { describe, expect, it } from "vitest";

import { conditionalHeaders, withBaseHref } from "./fetcher.js";

describe("withBaseHref (a page that arrived under another address)", () => {
  it("adds <base> right after <head>, so relative links resolve against the real address", () => {
    expect(withBaseHref("<html><head><title>T</title></head></html>", "https://a.test/x/y")).toBe(
      '<html><head><base href="https://a.test/x/y"><title>T</title></head></html>',
    );
  });

  it("keeps attributes on <head>", () => {
    expect(withBaseHref('<head lang="en"></head>', "https://a.test/")).toBe('<head lang="en"><base href="https://a.test/"></head>');
  });

  it("leaves a page that already has a <base> alone", () => {
    const html = '<head><base href="/other/"></head>';
    expect(withBaseHref(html, "https://a.test/")).toBe(html);
  });

  it("puts <base> first when the page has no <head>", () => {
    expect(withBaseHref("<p>hi</p>", "https://a.test/")).toBe('<base href="https://a.test/"><p>hi</p>');
  });

  it("escapes quotes and ampersands in the address", () => {
    expect(withBaseHref("<head></head>", 'https://a.test/?a=1&b="2"')).toBe(
      '<head><base href="https://a.test/?a=1&amp;b=&quot;2&quot;"></head>',
    );
  });
});

describe("conditionalHeaders (ADR-008: ask for the page only if it changed)", () => {
  it("sends back the saved ETag and Last-Modified", () => {
    expect(conditionalHeaders({ etag: '"abc"', lastModified: "Tue, 01 Dec 2026 10:00:00 GMT" })).toEqual({
      "if-none-match": '"abc"',
      "if-modified-since": "Tue, 01 Dec 2026 10:00:00 GMT",
    });
  });

  it("only what was saved; nothing without a saved copy", () => {
    expect(conditionalHeaders({ etag: null, lastModified: "Tue, 01 Dec 2026 10:00:00 GMT" })).toEqual({ "if-modified-since": "Tue, 01 Dec 2026 10:00:00 GMT" });
    expect(conditionalHeaders({ etag: 'W/"x"', lastModified: null })).toEqual({ "if-none-match": 'W/"x"' });
    expect(conditionalHeaders(null)).toEqual({});
  });
});
