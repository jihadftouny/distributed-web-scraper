import type { SiteConfig } from "../types.js";

/**
 * Site B (content rendered by JavaScript): Stanford ExploreCourses.
 *
 * - The search pages first return a script that reloads the page; the course
 *   results only exist after that runs, so this site uses the headless browser.
 * - No robots.txt (404), which means every path is allowed by convention.
 * - Login and profile pages are never followed (the brief bans anything behind
 *   a login); /browse only lists older academic years; /about isn't catalog data.
 * - The server is slow, and how slow varies: on Nov 27 a search page took
 *   from about 25 s to about 140 s (about 70 s to the first byte at worst);
 *   in the full crawl of Dec 2 a rendered results page took 5 to 108 s
 *   (median 52 s) with up to about 15 in flight. Hence the long timeout and
 *   the gentler 2 s gap between requests.
 * - Under load it sends searches to its login page (302 to /login, Dec 2):
 *   the redirect check refuses that hop, so such a page is kept empty, with
 *   no courses (docs/report-notes.md §7).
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
  selectors: {
    title: "title",
    content: "#searchResults",
    remove: [
      // A long description or instructor list comes twice: a short copy shown
      // and the full one hidden until "more" is clicked. Keep the full one.
      '[id^="shortDescription_"]',
      '[id^="shortInstructors_"]',
      // Script toggles ("more instructors", "Schedule for CS 24"): not content, no destination.
      'a[href="#"]',
    ],
  },
  // ADR-010: one course is one document, identified by its course code.
  courses: {
    item: ".searchResult, .searchResult-noBorder",
    courseCode: ".courseNumber",
    title: ".courseTitle",
    // A subject code, a space, a number with optional letters: "CS 106A", "MS&E 252", "CS 100BACE".
    courseCodePattern: /^[A-Z][A-Z0-9&]* \d+[A-Z0-9]*$/,
  },
};
