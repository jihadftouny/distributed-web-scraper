/**
 * The shapes shared by the crawler modules (and a few constants that go with
 * them). No logic lives here.
 */

/** How a site's pages are downloaded: a plain HTTP request, or a headless browser that runs the page's JavaScript. */
export type RenderMode = "static" | "browser";

/**
 * How a crawl treats pages it already has (ADR-018).
 * - incremental (the default): send back the saved ETag and Last-Modified, so
 *   an unchanged page can answer 304 and isn't downloaded again.
 * - full: send neither, so every page is downloaded again.
 * Either way the hash of the cleaned content decides whether a document gets
 * a new version (ADR-008), so a full crawl makes no false versions.
 */
export const CRAWL_MODES = ["incremental", "full"] as const;
export type CrawlMode = (typeof CRAWL_MODES)[number];
export const DEFAULT_CRAWL_MODE: CrawlMode = "incremental";

/**
 * Everything that differs between sites, as data. One crawler reads one of
 * these per site; adding a site means writing a new object, not new code.
 */
export interface SiteConfig {
  /** Short id used on the command line and stored with every page ("aub"). */
  id: string;
  name: string;
  /** Where a crawl starts (depth 0). */
  startUrls: string[];
  /** Domain limit: links to any other host are never followed. */
  allowedHosts: string[];
  /** Only paths starting with one of these are followed (keeps the crawl inside the catalog). */
  allowedPathPrefixes: string[];
  /** Paths starting with one of these are never followed (logins, old years). */
  deniedPathPrefixes: string[];
  /** Skip every URL that has a query string (?a=b). */
  skipQueryUrls: boolean;
  /** Lowercase the path when normalizing, for servers that ignore letter case. */
  lowercasePath: boolean;
  /** Rewrite http:// links to https:// when normalizing (the site serves everything over https). */
  forceHttps: boolean;
  render: RenderMode;
  /** Browser mode only: wait until this element exists before reading the page. */
  waitForSelector?: string;
  /** Give up on one request after this long. */
  fetchTimeoutMs: number;
  /** Politeness: at least this long between two requests to the site. */
  minIntervalMs: number;
  /** Where to read things from the page. */
  selectors: {
    /** CSS selector for the page title; falls back to <title>. */
    title: string;
    /**
     * The page's main content (M5 cleaning): everything outside it is page
     * furniture. Without it: <main>, then [role=main], then <body>. When it is
     * set and matches nothing, the page has no content (and its document is
     * rejected), rather than quietly keeping the whole page.
     */
    content?: string;
    /** Page furniture inside the content to drop as well: breadcrumbs, side menus, a short copy shown next to the full one. */
    remove?: string[];
  };
  /**
   * What one document is (ADR-010). Absent: the page is one document,
   * identified by its URL. Set: every element matching `item` is one course,
   * identified by its course code (a Stanford course has no link of its own).
   */
  courses?: CourseDocuments;
}

/** Selectors for sites where one course, not one page, is a document. */
export interface CourseDocuments {
  /** One element per course. */
  item: string;
  /** Inside the item: the course code ("CS 106A:"; a trailing colon is dropped). */
  courseCode: string;
  /** Inside the item: the course title. */
  title: string;
  /** What a course code looks like on this site; a document whose code doesn't match is rejected. */
  courseCodePattern: RegExp;
  /**
   * Yale (ADR-021): the code and the title share one line ("CPSC 1230a or b /
   * PLSC 3508a, YData: ..."). The first code on it, without its term letters,
   * is the course's; the text after the codes is its title. `courseCode` and
   * `title` then name that same line.
   */
  titleLine?: boolean;
  /**
   * Yale (ADR-021): a course is keyed by the page and its code
   * ("<page URL>#CPSC 1230"): a cross-listed course is listed on each of its
   * subjects' pages, one document per page.
   */
  keyByPage?: boolean;
  /** Yale: a page with no courses on it stays one page document, keyed by its URL (Phase 1's rule). */
  pageWhenNone?: boolean;
}

/** One downloaded page, exactly as it came back. */
export interface FetchResult {
  /** The URL we asked for (normalized). Pages are stored under this URL. */
  requestedUrl: string;
  /** Where we ended up after redirects. */
  finalUrl: string;
  status: number;
  contentType: string | null;
  /** Sent back on the next visit (If-None-Match, If-Modified-Since): ADR-008. */
  etag: string | null;
  lastModified: string | null;
  /** The Retry-After header, as sent (seconds or an HTTP date), for 429 and 503 answers. */
  retryAfter: string | null;
  body: string;
  fetchedAt: Date;
  durationMs: number;
  mode: RenderMode;
  redirects: number;
}

/** What a site sent to tell later visits whether the page changed (ADR-008). */
export interface Validators {
  etag: string | null;
  lastModified: string | null;
}

export interface PageLink {
  /** Absolute URL, resolved against the page, not yet normalized. */
  href: string;
  text: string;
}

export interface ParsedPage {
  title: string;
  links: PageLink[];
  /** Links ignored on purpose (empty, #anchor, mailto:, javascript:, unparsable). */
  skippedLinks: number;
  /** The page's own <meta name="robots"> instructions. */
  metaRobots: { noindex: boolean; nofollow: boolean };
}

/** A URL waiting in the frontier, with how many clicks it is from a start URL. */
export interface FrontierEntry {
  url: string;
  depth: number;
}
