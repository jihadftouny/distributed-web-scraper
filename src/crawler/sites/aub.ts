import type { SiteConfig } from "../types.js";

/**
 * Site A (mostly static HTML): the AUB catalogue, a SharePoint site.
 *
 * - robots.txt disallows URLs that have a "?" with a "/" somewhere after it.
 *   We skip every URL with a query string: stricter than robots.txt, never
 *   weaker, and the catalogue pages themselves never need one.
 * - SharePoint ignores letter case in paths (/Pages/ and /pages/ serve the
 *   same page; checked Nov 27), so paths are lowercased to avoid crawling the
 *   same page twice under two spellings.
 */
export const aub: SiteConfig = {
  id: "aub",
  name: "AUB Catalogue 2026-27",
  startUrls: ["https://www.aub.edu/Registrar/catalogue2026-27/ug/Pages/default.aspx"],
  allowedHosts: ["www.aub.edu"],
  allowedPathPrefixes: ["/registrar/catalogue2026-27/"],
  deniedPathPrefixes: [],
  skipQueryUrls: true,
  lowercasePath: true,
  forceHttps: true,
  render: "static",
  fetchTimeoutMs: 30_000,
  minIntervalMs: 1_000,
  // The <h1> on AUB pages is the university name on every page; <title> names the page.
  selectors: { title: "title" },
};
