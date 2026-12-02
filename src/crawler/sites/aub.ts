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
  selectors: {
    // The <h1> on AUB pages is the university name on every page; <title> names the page.
    title: "title",
    // SharePoint's main placeholder: the page's own content, without the site's menus and footer.
    content: "#DeltaPlaceHolderMain",
    remove: [
      ".breadcrumb-container", // Home > Registrar > Catalogue
      ".rightnavsection", // the side menu: every section of the catalogue, on every page
      "#DeltaPlaceHolderMain > h1", // hidden: the university name again
      '[id^="ctl00_PlaceHolderMain_"][id$="_label"]', // hidden SharePoint field labels ("Page Content")
      ".ms-hide", // SharePoint's hidden help menu
    ],
  },
};
