import { describe, expect, it } from "vitest";

import { decodeDocumentId, encodeDocumentId } from "./documentId.js";

describe("document ids: the site and the document key in one URL-safe token (ADR-008)", () => {
  it("round-trips a page document (its key is a URL) and a Stanford course (its key is a code)", () => {
    const page = { site: "aub", documentKey: "https://www.aub.edu/registrar/catalogue2026-27/ug/pages/default.aspx?x=1&y=2" };
    const course = { site: "stanford", documentKey: "MS&E 252" };
    for (const ref of [page, course]) {
      const id = encodeDocumentId(ref.site, ref.documentKey);
      expect(id).toMatch(/^[A-Za-z0-9_-]+$/); // nothing that needs escaping in a path
      expect(decodeDocumentId(id)).toEqual(ref);
    }
  });

  it("refuses anything this API didn't make", () => {
    expect(decodeDocumentId("not base64url!")).toBeNull();
    expect(decodeDocumentId(Buffer.from("no separator").toString("base64url"))).toBeNull();
    expect(decodeDocumentId(Buffer.from("\nno-site").toString("base64url"))).toBeNull();
    expect(decodeDocumentId(Buffer.from("aub\n").toString("base64url"))).toBeNull();
    expect(decodeDocumentId(Buffer.from([0x61, 0x0a, 0xff, 0xfe]).toString("base64url"))).toBeNull(); // not UTF-8
  });
});
