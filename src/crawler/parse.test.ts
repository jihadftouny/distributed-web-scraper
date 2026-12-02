import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { parsePage } from "./parse.js";
import { aub } from "./sites/aub.js";
import { stanford } from "./sites/stanford.js";
import { yale } from "./sites/yale.js";

const fixture = (name: string): string => readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url), "utf8");

describe("parsePage on saved real pages", () => {
  it("AUB: title from <title> (the <h1> is the university name), relative links made absolute", () => {
    const page = parsePage(fixture("aub-catalogue-ug.html"), "https://www.aub.edu/Registrar/catalogue2026-27/ug/Pages/default.aspx", aub);
    expect(page.title).toBe("Undergraduate Catalogue 2026-27");
    expect(page.links.map((link) => link.href)).toContain("https://www.aub.edu/Registrar/catalogue2026-27/ug/Pages/fas.aspx");
    expect(page.links.every((link) => link.href.startsWith("http"))).toBe(true);
    // 192 <a href> on the page; the mailto:, javascript: and #anchor ones are skipped, not returned.
    expect(page.links.length + page.skippedLinks).toBe(192);
    expect(page.skippedLinks).toBeGreaterThan(0);
  });

  it("Yale: title from the page's own <h1> (the <title> has a ' < Yale University' suffix; the header's <h1> is the edition)", () => {
    const page = parsePage(fixture("yale-ycps.html"), "https://catalog.yale.edu/ycps/", yale);
    expect(page.title).toBe("A Message from the Dean of Yale College");
    expect(page.links).toContainEqual({ href: "https://catalog.yale.edu/ycps/subjects-of-instruction/", text: "Subjects of Instruction" });
  });

  it("Stanford, page rendered by the browser: finds the link to results page 2", () => {
    const url = "https://explorecourses.stanford.edu/search?view=catalog&academicYear=&page=0&q=CS&filter-departmentcode-CS=on&filter-coursestatus-Active=on&filter-term-Winter=on";
    const page = parsePage(fixture("stanford-search-cs.rendered.html"), url, stanford);
    expect(page.title).toBe("Stanford University Explore Courses");
    expect(page.links.some((link) => link.href.includes("page=1") && link.href.startsWith("https://explorecourses.stanford.edu/search?"))).toBe(true);
  });

  it("reads the page's own robots instructions", () => {
    const html = '<html><head><meta name="ROBOTS" content="noindex, NoFollow"></head><body><a href="/x">x</a></body></html>';
    expect(parsePage(html, "https://example.edu/", yale).metaRobots).toEqual({ noindex: true, nofollow: true });
    expect(parsePage("<a href='/x'>x</a>", "https://example.edu/", yale).metaRobots).toEqual({ noindex: false, nofollow: false });
  });

  it("resolves links against <base href> when the page sets one", () => {
    const html = '<html><head><base href="https://example.edu/docs/"></head><body><a href="page.html">p</a></body></html>';
    expect(parsePage(html, "https://example.edu/other/index.html", yale).links[0]?.href).toBe("https://example.edu/docs/page.html");
  });

  it("collapses whitespace in link text", () => {
    const page = parsePage('<a href="/a">  Section\n\t 18  </a>', "https://example.edu/", yale);
    expect(page.links[0]?.text).toBe("Section 18");
  });
});
