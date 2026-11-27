import type { Browser, Route } from "playwright";

import { createLogger } from "../shared/logger.js";
import type { FetchResult, SiteConfig } from "./types.js";

const log = createLogger("fetcher");

const MAX_REDIRECTS = 5;
const ACCEPT_HTML = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5";

/**
 * Asked before following a redirect. Returns the normalized URL to go to, or
 * null to stop there (out of scope, or robots.txt disallows it). Every hop is
 * a new request to the site, so the caller also applies the polite delay.
 */
export type BeforeRedirect = (url: string) => Promise<string | null>;

export interface FetchDeps {
  userAgent: string;
  renderer: BrowserRenderer;
  beforeRedirect: BeforeRedirect;
}

/** Downloads one page the way its site needs: a plain request, or the headless browser. */
export async function fetchPage(url: string, site: SiteConfig, deps: FetchDeps): Promise<FetchResult> {
  if (site.render === "browser") {
    return deps.renderer.render(url, { timeoutMs: site.fetchTimeoutMs, waitForSelector: site.waitForSelector });
  }
  return fetchStatic(url, {
    userAgent: deps.userAgent,
    timeoutMs: site.fetchTimeoutMs,
    beforeRedirect: deps.beforeRedirect,
  });
}

/**
 * Plain HTTP GET for a static page.
 *
 * Redirects are followed by hand (redirect: "manual"), not automatically:
 * an automatic follow would request the new URL without checking it against
 * the site's scope and robots.txt first.
 */
export async function fetchStatic(
  url: string,
  options: { userAgent: string; timeoutMs: number; beforeRedirect: BeforeRedirect },
): Promise<FetchResult> {
  const startedAt = Date.now();
  let current = url;
  for (let redirects = 0; ; redirects++) {
    log.debug("GET", { url: current, redirects });
    const response = await fetch(current, {
      redirect: "manual",
      headers: { "user-agent": options.userAgent, accept: ACCEPT_HTML },
      signal: AbortSignal.timeout(options.timeoutMs),
    });

    const location = response.headers.get("location");
    if (isRedirect(response.status) && location) {
      await response.body?.cancel(); // free the connection; a redirect's body is never used
      const target = new URL(location, current).toString();
      if (redirects >= MAX_REDIRECTS) {
        throw new Error(`more than ${MAX_REDIRECTS} redirects, last one to ${target}`);
      }
      const next = await options.beforeRedirect(target);
      if (next === null) {
        log.info("redirect not followed (out of scope or disallowed)", { from: current, to: target, status: response.status });
        return toResult(url, current, response, "", startedAt, redirects);
      }
      log.debug("following redirect", { from: current, to: next, status: response.status });
      current = next;
      continue;
    }

    const body = await response.text();
    return toResult(url, current, response, body, startedAt, redirects);
  }
}

/** Small text files (robots.txt). Redirects are followed automatically: robots.txt may move, and RFC 9309 says follow up to 5. */
export async function httpGetText(
  url: string,
  options: { userAgent: string; timeoutMs: number },
): Promise<{ status: number; body: string }> {
  const response = await fetch(url, {
    headers: { "user-agent": options.userAgent },
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  return { status: response.status, body: await response.text() };
}

function isRedirect(status: number): boolean {
  return [301, 302, 303, 307, 308].includes(status);
}

function toResult(
  requestedUrl: string,
  finalUrl: string,
  response: Response,
  body: string,
  startedAt: number,
  redirects: number,
): FetchResult {
  return {
    requestedUrl,
    finalUrl,
    status: response.status,
    contentType: response.headers.get("content-type"),
    etag: response.headers.get("etag"),
    lastModified: response.headers.get("last-modified"),
    retryAfter: response.headers.get("retry-after"),
    body,
    fetchedAt: new Date(startedAt),
    durationMs: Date.now() - startedAt,
    mode: "static",
    redirects,
  };
}

/** Requests the browser skips: not needed to read the page's text, and each one is a request to someone's server. */
const SKIPPED_RESOURCE_TYPES = new Set(["image", "font", "media", "stylesheet"]);
const SKIPPED_HOSTS = ["google-analytics.com", "googletagmanager.com", "hotjar.com"];

/**
 * Owns the headless browser (Playwright's Chromium) for sites whose content
 * only appears after their JavaScript runs.
 *
 * A class because it holds state: one browser, started on first use and kept
 * open between pages (starting one takes about half a second). Playwright is
 * imported only when the first page is rendered, so static-only crawls and
 * the API never load it.
 */
export class BrowserRenderer {
  private browser: Promise<Browser> | undefined;

  constructor(private readonly userAgent: string) {}

  async render(url: string, options: { timeoutMs: number; waitForSelector?: string }): Promise<FetchResult> {
    const startedAt = Date.now();
    const browser = await this.getBrowser();
    // A fresh context per page: no cookies or storage carried from one page to the next.
    const context = await browser.newContext({ userAgent: this.userAgent });
    try {
      const page = await context.newPage();
      await page.route("**/*", (route) => this.filterRequest(route));
      log.debug("rendering", { url, timeoutMs: options.timeoutMs });
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });

      if (options.waitForSelector) {
        try {
          await page.waitForSelector(options.waitForSelector, { timeout: options.timeoutMs });
        } catch {
          // Keep what is there: a page without results is still a page.
          log.warn("expected content never appeared; keeping the page as it is", { url, selector: options.waitForSelector });
        }
      }

      const headers = response?.headers() ?? {};
      const result: FetchResult = {
        requestedUrl: url,
        finalUrl: page.url(),
        status: response?.status() ?? 0,
        contentType: headers["content-type"] ?? null,
        etag: headers["etag"] ?? null,
        lastModified: headers["last-modified"] ?? null,
        retryAfter: headers["retry-after"] ?? null,
        body: await page.content(),
        fetchedAt: new Date(startedAt),
        durationMs: Date.now() - startedAt,
        mode: "browser",
        // The browser follows redirects itself (including script reloads); we only see where it ended.
        redirects: 0,
      };
      log.debug("rendered", { url, finalUrl: result.finalUrl, status: result.status, ms: result.durationMs });
      return result;
    } finally {
      await context.close();
    }
  }

  async close(): Promise<void> {
    if (!this.browser) return;
    const browser = await this.browser;
    await browser.close();
    log.info("headless browser closed");
  }

  private getBrowser(): Promise<Browser> {
    // Stored before it resolves, so two pages asking at once share one launch.
    if (!this.browser) {
      this.browser = (async () => {
        log.info("launching headless browser");
        const { chromium } = await import("playwright");
        const browser = await chromium.launch({ headless: true });
        log.info("headless browser ready", { version: browser.version() });
        return browser;
      })();
    }
    return this.browser;
  }

  private async filterRequest(route: Route): Promise<void> {
    const request = route.request();
    const host = new URL(request.url()).hostname;
    if (SKIPPED_RESOURCE_TYPES.has(request.resourceType()) || SKIPPED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
      await route.abort();
      return;
    }
    await route.continue();
  }
}
