import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * The committed sample export (export/, a graded deliverable) against the
 * brief: at least 100 cleaned documents per site, each with the fields a
 * document must have, and one document with several versions. A unit test:
 * it reads the files only, so a re-export that breaks the deliverable fails
 * here before anyone submits it. (`npm run export` writes them; its own logic
 * is tested in export.test.ts and export.integration.test.ts.)
 */
const EXPORT_DIR = join(import.meta.dirname, "..", "..", "export");

interface Doc {
  id: string;
  site: string;
  documentKey: string;
  version: number;
  url: string;
  title: string;
  courseCode: string | null;
  contentHash: string;
  removed: boolean;
  crawledAt: string;
  blocks: Array<{ type: string; text?: string; header?: string[] | null; rows?: string[][] | null }>;
  links: Array<{ targetUrl: string; text: string }>;
}

function readSite(site: string): Doc[] {
  return readFileSync(join(EXPORT_DIR, `${site}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Doc);
}

/** The brief's minimum: ID, URL, site, title, content blocks, content hash, crawl time and version. */
function expectDocument(doc: Doc, site: string): void {
  const where = `${site} ${doc.url}`;
  expect(doc.id, where).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(doc.site, where).toBe(site);
  expect(doc.url, where).toMatch(/^https:\/\//);
  expect(doc.title.trim(), where).not.toBe("");
  expect(doc.blocks.length, where).toBeGreaterThan(0);
  for (const block of doc.blocks) expect(["heading", "paragraph", "list", "table"], where).toContain(block.type);
  expect(doc.contentHash, where).toMatch(/^[0-9a-f]{64}$/);
  expect(Number.isNaN(Date.parse(doc.crawledAt)), where).toBe(false);
  expect(doc.version, where).toBeGreaterThanOrEqual(1);
  expect(Array.isArray(doc.links), where).toBe(true);
}

describe("the committed sample export (export/): the brief's deliverable", () => {
  for (const site of ["aub", "stanford", "yale"]) {
    it(`${site}: at least 100 cleaned documents, each with the brief's fields, no id twice`, () => {
      const docs = readSite(site);
      expect(docs.length).toBeGreaterThanOrEqual(100);
      for (const doc of docs) expectDocument(doc, site);
      expect(new Set(docs.map((d) => d.id)).size).toBe(docs.length);
    });
  }

  it("Stanford's site-specific field: every course has its course code", () => {
    for (const doc of readSite("stanford")) expect(doc.courseCode, doc.url).toMatch(/^[A-Z&]+ \d+[A-Z]*$/);
  });

  it("Stanford: no instructor's name, no email address (Stanford's terms restrict republishing; src/export/redact.ts)", () => {
    for (const doc of readSite("stanford")) {
      for (const block of doc.blocks) {
        expect(block.text, doc.documentKey).not.toMatch(/Instructors?:/);
        expect(block.text, doc.documentKey).not.toMatch(/\((PI|TA|SI)\)/);
        expect(block.text, doc.documentKey).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.-]+/);
      }
      for (const link of doc.links) expect(link.targetUrl, doc.documentKey).not.toMatch(/\/instructor\//);
    }
  });

  it("the extra content type: tables kept as rows and columns (AUB and Yale)", () => {
    for (const site of ["aub", "yale"]) {
      const tables = readSite(site).flatMap((d) => d.blocks.filter((b) => b.type === "table"));
      expect(tables.length, site).toBeGreaterThan(0);
      for (const table of tables) expect(Array.isArray(table.rows) && table.rows.every((row) => Array.isArray(row)), site).toBe(true);
    }
  });

  it("links are kept per document (target and text)", () => {
    const withLinks = readSite("yale").filter((d) => d.links.length > 0);
    expect(withLinks.length).toBeGreaterThan(0);
    expect(withLinks[0]!.links[0]).toEqual({ targetUrl: expect.stringMatching(/^https?:\/\//), text: expect.any(String) });
  });

  it("several-versions.json: one document with several versions, numbered 1 to n, each a different content hash", () => {
    const multi = JSON.parse(readFileSync(join(EXPORT_DIR, "several-versions.json"), "utf8")) as { id: string; versions: Doc[] };
    expect(multi.versions.length).toBeGreaterThanOrEqual(2);
    expect(multi.versions.map((v) => v.version)).toEqual(multi.versions.map((_, i) => i + 1));
    expect(new Set(multi.versions.map((v) => v.contentHash)).size).toBe(multi.versions.length);
    for (const version of multi.versions) {
      expect(version.id).toBe(multi.id);
      expect(version.blocks.length).toBeGreaterThan(0);
    }
  });
});
