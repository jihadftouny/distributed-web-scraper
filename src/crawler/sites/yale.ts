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
  // <title> reads "Page < Yale University"; the <h1> is the clean page name.
  selectors: { title: "h1" },
};
