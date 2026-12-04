import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { Block } from "./clean.js";
import { buildDocuments, contentHash, searchBody, type CleanDocument } from "./documents.js";
import { validateDocument } from "./documentSchema.js";
import { parsePage } from "./parse.js";
import { aub } from "./sites/aub.js";
import { stanford } from "./sites/stanford.js";
import { testSite } from "./sites/testsite.js";
import { yale } from "./sites/yale.js";
import type { SiteConfig } from "./types.js";

const fixture = (name: string): string => readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url), "utf8");
const crawledAt = new Date("2026-12-01T10:00:00Z");

/** What crawlOne does with a fetched page: parse it, then build its documents. */
function documentsOf(html: string, url: string, site: SiteConfig): CleanDocument[] {
  return buildDocuments({ html, url, finalUrl: url, crawledAt, parsed: parsePage(html, url, site) }, site);
}

const AUB_URL = "https://www.aub.edu/registrar/catalogue2026-27/ug/pages/default.aspx";
const STANFORD_URL =
  "https://explorecourses.stanford.edu/search?academicYear=&filter-coursestatus-Active=on&filter-departmentcode-CS=on&filter-term-Winter=on&page=0&q=CS&view=catalog";

describe("one page, one document (AUB, Yale)", () => {
  it("AUB: identified by its URL, titled by <title>, with its blocks and every link on the page", () => {
    const html = fixture("aub-catalogue-ug.html");
    const [doc, ...more] = documentsOf(html, AUB_URL, aub);
    expect(more).toHaveLength(0);
    expect(doc).toMatchObject({ site: "aub", documentKey: AUB_URL, url: AUB_URL, title: "Undergraduate Catalogue 2026-27", courseCode: null, crawledAt });
    expect(doc!.blocks[0]).toEqual({ type: "heading", level: 2, text: "Undergraduate Catalogue 2026-27" });
    // All of them, in scope or not (ADR-009): the same links the crawl follows.
    expect(doc!.links).toHaveLength(parsePage(html, AUB_URL, aub).links.length);
    // On AUB's own host a link is normalized like the crawl's URLs (paths lowercased) ...
    expect(doc!.links).toContainEqual({ targetUrl: "https://www.aub.edu/registrar/catalogue2026-27/ug/pages/fas.aspx", text: "Section 18 - Faculty of Arts and Sciences (FAS)" });
    // ... and elsewhere it keeps its letter case.
    expect(doc!.links.map((link) => link.targetUrl)).toContain("http://twitter.com/AUB_Lebanon");
    expect(doc!.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(validateDocument(doc!, aub)).toEqual({ ok: true });
  });

  it("Yale: the page's own <h1> is the title", () => {
    const [doc] = documentsOf(fixture("yale-ycps.html"), "https://catalog.yale.edu/ycps/", yale);
    expect(doc!.title).toBe("A Message from the Dean of Yale College");
    expect(validateDocument(doc!, yale)).toEqual({ ok: true });
  });
});

describe("one Stanford course, one document (ADR-010)", () => {
  const docs = documentsOf(fixture("stanford-search-cs.rendered.html"), STANFORD_URL, stanford);
  const course = (code: string): CleanDocument => docs.find((doc) => doc.documentKey === code)!;

  it("the results page holds 10 courses: 10 documents, each identified by its course code", () => {
    expect(docs.map((doc) => doc.documentKey)).toEqual([
      "CS 11SI", "CS 22A", "CS 24", "CS 33", "CS 50N", "CS 51", "CS 88", "CS 99", "CS 100ACE", "CS 100BACE",
    ]);
    for (const doc of docs) {
      expect(doc.courseCode).toBe(doc.documentKey);
      expect(doc.url).toBe(STANFORD_URL); // the page it was read from; a course has no link of its own
      expect(validateDocument(doc, stanford)).toEqual({ ok: true });
    }
  });

  it("title and blocks come from the course alone", () => {
    const cs24 = course("CS 24");
    expect(cs24.title).toBe("Minds and Machines (LINGUIST 35, PHIL 99, PSYCH 35, SYMSYS 1, SYMSYS 200)");
    expect(cs24.blocks[0]).toEqual({ type: "heading", level: 2, text: "CS 24: Minds and Machines (LINGUIST 35, PHIL 99, PSYCH 35, SYMSYS 1, SYMSYS 200)" });
    expect(cs24.blocks).toContainEqual({ type: "paragraph", text: "Terms: Aut, Win, Spr | Units: 4 | UG Reqs: WAY-FR, GER:DB-SocSci" });
    expect(cs24.blocks.filter((block) => block.type === "heading" && block.level === 3).map((block) => block.text)).toEqual([
      "2026-2027 Autumn",
      "2026-2027 Winter",
      "2026-2027 Spring",
    ]);
    const text = cs24.blocks.map((block) => block.text).join("\n");
    expect(text).not.toContain("CS 22A"); // nothing from the course before it
    expect(text).not.toContain("early morning"); // nor from the search filters
  });

  it("keeps the full description and instructor list, not the short copies or the script toggles", () => {
    const cs22a = course("CS 22A").blocks.map((block) => block.text).join("\n");
    expect(cs22a).toContain("This course also demystifies essential jargon");
    expect(cs22a).not.toContain("more »");
    const cs24 = course("CS 24").blocks.map((block) => block.text).join("\n");
    expect(cs24).toContain("Instructor, L. (TA)"); // only in the full list (the fixture's names are placeholders)
    expect(cs24).not.toMatch(/more instructors|fewer instructors|Schedule for CS 24/);
  });

  it("its links are the ones inside the course, absolute", () => {
    const links = course("CS 24").links;
    expect(links).toContainEqual({ targetUrl: "https://explorecourses.stanford.edu/instructor/instructor-c", text: "Instructor, C. (PI)" });
    expect(links.map((link) => link.targetUrl)).toContain(
      "https://explorecourses.stanford.edu/search?filter-coursestatus-Active=on&page=0&q=SYMSYS100&view=catalog",
    );
    expect(links.every((link) => link.targetUrl.startsWith("http"))).toBe(true);
  });

  it("a page with no results (the home page) holds no documents", () => {
    expect(documentsOf(fixture("stanford-home.html"), "https://explorecourses.stanford.edu/", stanford)).toEqual([]);
  });
});

describe("contentHash: the cleaned content decides, not the raw HTML (ADR-008)", () => {
  const html = fixture("aub-catalogue-ug.html");
  const hash = (page: string): string => documentsOf(page, AUB_URL, aub)[0]!.contentHash;

  it("AUB's raw HTML carries the time it was served; another visit's time changes the HTML, not the hash", () => {
    const served = "2026-11-27T15:13:26.6458138Z";
    expect(html).toContain(served);
    const nextVisit = html.split(served).join("2026-12-01T09:00:00.0000000Z");
    expect(nextVisit).not.toBe(html);
    expect(hash(nextVisit)).toBe(hash(html));
  });

  it("a changed word in the content, or the title, changes the hash", () => {
    expect(hash(html.replace("Section 24 - Faculty List", "Section 24 - Faculty Directory"))).not.toBe(hash(html));
    expect(hash(html.replace("<title>", "<title>New "))).not.toBe(hash(html));
  });

  it("covers the block structure too: the same words as a heading or as a paragraph hash differently", () => {
    const asHeading: Block[] = [{ type: "heading", level: 2, text: "Fees" }];
    const asParagraph: Block[] = [{ type: "paragraph", text: "Fees" }];
    expect(contentHash("T", asHeading)).not.toBe(contentHash("T", asParagraph));
    expect(contentHash("T", asHeading)).toBe(contentHash("T", [{ type: "heading", level: 2, text: "Fees" }]));
  });
});

describe("searchBody: the text full-text search reads (ADR-012)", () => {
  it("every block's text in page order, one block per line; a table's rows included", () => {
    const blocks: Block[] = [
      { type: "heading", level: 1, text: "Machine Learning" },
      { type: "paragraph", text: "Supervised and unsupervised methods." },
      { type: "table", text: "Course | Credits\nCMPS 261 | 3", header: ["Course", "Credits"], rows: [["CMPS 261", "3"]] },
    ];
    expect(searchBody(blocks)).toBe("Machine Learning\nSupervised and unsupervised methods.\nCourse | Credits\nCMPS 261 | 3");
  });

  it("no blocks, no text", () => {
    expect(searchBody([])).toBe("");
  });
});

describe("validateDocument (Zod, before every save)", () => {
  const site = testSite("http://localhost:4100", 0);
  const valid: CleanDocument = {
    site: "testsite",
    documentKey: "http://localhost:4100/page/1",
    url: "http://localhost:4100/page/1",
    title: "Page 1",
    blocks: [{ type: "paragraph", text: "Hello" }],
    links: [],
    courseCode: null,
    contentHash: "a".repeat(64),
    crawledAt,
  };

  it("accepts a valid document", () => {
    expect(validateDocument(valid, site)).toEqual({ ok: true });
  });

  it("rejects with a reason that names each field that is wrong", () => {
    expect(validateDocument({ ...valid, title: " ", blocks: [] }, site)).toEqual({
      ok: false,
      reason: "title: is empty; blocks: has no content blocks",
    });
    expect(validateDocument({ ...valid, title: "x".repeat(501) }, site)).toMatchObject({ ok: false, reason: expect.stringMatching(/^title: is longer than 500/) });
    expect(validateDocument({ ...valid, url: "ftp://x" }, site)).toMatchObject({ ok: false, reason: "url: is not an http(s) URL" });
  });

  it("rejects text Postgres can't store (a NUL character)", () => {
    const nul = String.fromCharCode(0);
    expect(validateDocument({ ...valid, blocks: [{ type: "paragraph", text: `a${nul}b` }] }, site)).toEqual({
      ok: false,
      reason: "blocks.0.text: contains a NUL character",
    });
  });

  it("rejects a table whose rows aren't all the same width", () => {
    const table: Block = { type: "table", text: "a | b\nc", header: ["a", "b"], rows: [["c"]] };
    expect(validateDocument({ ...valid, blocks: [table] }, site)).toEqual({ ok: false, reason: "blocks.0.rows: rows of different widths" });
  });

  it("Stanford: a course document needs a course code that looks like one", () => {
    const course = { ...valid, site: "stanford", documentKey: "CS 106A", courseCode: "CS 106A" };
    expect(validateDocument(course, stanford)).toEqual({ ok: true });
    expect(validateDocument({ ...course, courseCode: "MS&E 252" }, stanford)).toEqual({ ok: true });
    expect(validateDocument({ ...course, documentKey: "", courseCode: "" }, stanford)).toEqual({
      ok: false,
      reason: 'documentKey: is empty; courseCode: "" is not a course code',
    });
    expect(validateDocument({ ...course, courseCode: "Prerequisites" }, stanford)).toMatchObject({ ok: false });
    expect(validateDocument({ ...valid, courseCode: "CS 1" }, site)).toEqual({ ok: false, reason: "courseCode: is set on a page document" });
  });
});
