import type { SiteConfig } from "../types.js";

/**
 * Site B (content rendered by JavaScript): Stanford ExploreCourses.
 *
 * - The search pages first return a script that reloads the page; the course
 *   results only exist after that runs, so this site uses the headless browser.
 * - No robots.txt (404), which means every path is allowed by convention.
 * - Login and profile pages are never followed (the brief bans anything behind
 *   a login); /browse only lists older academic years; /about isn't catalog data.
 * - The server is very slow: about 70 s to the first byte, about 140 s for one
 *   rendered search page (measured Nov 27). Hence the long timeout and the
 *   gentler 2 s gap between requests.
 */
export const stanford: SiteConfig = {
  id: "stanford",
  name: "Stanford ExploreCourses",
  startUrls: ["https://explorecourses.stanford.edu/"],
  allowedHosts: ["explorecourses.stanford.edu"],
  allowedPathPrefixes: ["/"],
  // /about is site information, not catalog data (and timed out at 180 s on Nov 27).
  deniedPathPrefixes: ["/login", "/myprofile", "/browse", "/about"],
  skipQueryUrls: false,
  lowercasePath: false,
  forceHttps: true,
  render: "browser",
  // The footer closes every real page (home and search alike) and is missing
  // from the reload script, so "footer present" means the real page arrived.
  // Not #searchResults: the home page and empty searches don't have it, and
  // would wait out the whole timeout.
  waitForSelector: "#footerStripe",
  fetchTimeoutMs: 180_000,
  minIntervalMs: 2_000,
  selectors: { title: "title" },
};
