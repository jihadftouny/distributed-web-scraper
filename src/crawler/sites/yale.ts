import type { SiteConfig } from "../types.js";

/**
 * Site C (500+ pages): the Yale catalog (CourseLeaf).
 *
 * - Its sitemap lists 1,474 pages (Nov 27). The crawl starts at Yale College
 *   Programs of Study and stays on catalog.yale.edu.
 * - robots.txt disallows admin and internal folders (/search/, /archive/,
 *   /pdf/ ...); the robots check handles those, nothing extra here.
 */
export const yale: SiteConfig = {
  id: "yale",
  name: "Yale University Catalog",
  startUrls: ["https://catalog.yale.edu/ycps/"],
  allowedHosts: ["catalog.yale.edu"],
  allowedPathPrefixes: ["/"],
  deniedPathPrefixes: [],
  skipQueryUrls: false,
  lowercasePath: false,
  // Its menus link to http://catalog.yale.edu/...; without this, each such page would be crawled twice.
  forceHttps: true,
  render: "static",
  fetchTimeoutMs: 30_000,
  minIntervalMs: 1_000,
  selectors: {
    // <title> reads "Page < Yale University"; the page's own <h1> is the clean
    // page name. Inside #content: the first <h1> on the page is the edition's
    // name in the site header ("Yale College Programs of Study 2026–2027"),
    // the same on every page.
    title: "#content h1",
    content: "#content",
  },
  // Phase 2 (ADR-021): each course on a subject page is a document of its own,
  // like Stanford's. A subject page lists a department's courses as
  // <div class="courseblock">, each opening with its title line
  // "<strong>CPSC 1230a or b / PLSC 3508a, YData: ...</strong> <span class="instructor">".
  // Every other page (programs, policies) stays one document per page.
  courses: {
    item: ".courseblock",
    courseCode: ".courseblocktitle strong",
    title: ".courseblocktitle strong",
    courseCodePattern: /^[A-Z][A-Z&]* \d{3,4}[A-Z]?$/,
    titleLine: true,
    keyByPage: true,
    pageWhenNone: true,
  },
};
