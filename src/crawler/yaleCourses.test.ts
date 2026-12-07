import { describe, expect, it } from "vitest";

import { validateDocument } from "./documentSchema.js";
import { buildDocuments, splitTitleLine } from "./documents.js";
import { parsePage } from "./parse.js";
import { yale } from "./sites/yale.js";

/** ADR-021: one document per Yale course, read from a stored subject page. */

const SUBJECT_PAGE = `<html><head><title>Computer Science &lt; Yale</title></head><body>
<div id="content"><h1>Computer Science (CPSC)</h1>
<div class="sc_sccoursedescs">
<div class="courseblock">
<p class="hangindent courseblocktitle"><strong>CPSC 1230a or b / PLSC 3508a or b / S&amp;DS 1230a or b, YData: An Introduction to Data Science</strong>  <span class="instructor">Ethan Meyers</span></p>
<p class="courseblockdesc">Computational, programming, and statistical skills for data science.</p>
</div><div class="courseblock">
<p class="hangindent courseblocktitle"><strong>* CPSC 0350b / MUSI 0035b, Twenty-First Century Electronic and Computer Music Techniques</strong>  <span class="instructor">Scott Petersen</span></p>
<p class="courseblockdesc">Exploration of electronic and computer music. Prerequisite: CPSC 201.</p>
</div></div></div></body></html>`;

const PROGRAM_PAGE = `<html><head><title>Computer Science &lt; Yale</title></head><body>
<div id="content"><h1>Computer Science</h1><h2>Requirements of the Major</h2><p>Twelve term courses are required.</p></div></body></html>`;

function docsOf(html: string, url: string) {
  return buildDocuments({ html, url, finalUrl: url, crawledAt: new Date("2026-12-07T00:00:00Z"), parsed: parsePage(html, url, yale) }, yale);
}

describe("splitTitleLine (Yale's title line)", () => {
  it("takes the first code without its term letters, and the title after the codes", () => {
    expect(splitTitleLine("CPSC 1230a or b / PLSC 3508a or b / S&DS 1230a or b, YData: An Introduction to Data Science")).toEqual({
      code: "CPSC 1230",
      codes: ["CPSC 1230", "PLSC 3508", "S&DS 1230"],
      title: "YData: An Introduction to Data Science",
    });
  });

  it('drops the "*" and "[" marks and reads "and" between two-term codes', () => {
    expect(splitTitleLine("* AMST 4471a and AMST 4472b, Individual Reading").code).toBe("AMST 4471");
    expect(splitTitleLine("[ ANTH 237, Karl Marx's Capital")).toMatchObject({ code: "ANTH 237", title: "Karl Marx's Capital" });
  });

  it("keeps a title that doesn't read as codes and gives no code (validation rejects it)", () => {
    expect(splitTitleLine("Something else entirely")).toEqual({ code: "", codes: [], title: "Something else entirely" });
  });
});

describe("Yale course documents (ADR-021)", () => {
  it("cuts a subject page into one document per course, keyed by the page and the code", () => {
    const url = "https://catalog.yale.edu/ycps/courses/cpsc/";
    const docs = docsOf(SUBJECT_PAGE, url);
    expect(docs.map((d) => d.documentKey)).toEqual([`${url}#CPSC 1230`, `${url}#CPSC 0350`]);
    expect(docs[0]).toMatchObject({ courseCode: "CPSC 1230", title: "YData: An Introduction to Data Science", url });
    // The title line (with Yale's instructor) and the description are the course's blocks.
    expect(docs[0]!.blocks.map((b) => b.text).join("\n")).toContain("Ethan Meyers");
    for (const doc of docs) expect(validateDocument(doc, yale)).toEqual({ ok: true });
  });

  it("keeps a page with no courses as one page document, keyed by its URL", () => {
    const url = "https://catalog.yale.edu/ycps/subjects-of-instruction/computer-science/";
    const docs = docsOf(PROGRAM_PAGE, url);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ documentKey: url, courseCode: null });
    expect(validateDocument(docs[0]!, yale)).toEqual({ ok: true });
  });
});
