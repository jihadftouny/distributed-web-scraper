import { describe, expect, it } from "vitest";

import { jsonErrorAt } from "./reask.js";

describe("jsonErrorAt (the re-ask's log of where a reply stops being JSON)", () => {
  it("is null for JSON, fenced or not", () => {
    expect(jsonErrorAt('{"nodes": [], "edges": []}')).toBeNull();
    expect(jsonErrorAt('```json\n{"nodes": []}\n```')).toBeNull();
  });

  it("names the parser's message and the text around a bare key", () => {
    const at = jsonErrorAt('{"nodes": [{"type": "Topic", "name": "x", span: "x"}]}');
    expect(at?.error).toMatch(/property name/);
    expect(at?.around).toContain("span:");
  });
});
