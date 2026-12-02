import type { Browser, Page, Response as BrowserResponse, Route } from "playwright";

import { createLogger } from "../shared/logger.js";
import type { FetchResult, SiteConfig, Validators } from "./types.js";

const log = createLogger("fetcher");

const MAX_REDIRECTS = 5;
const ACCEPT_HTML = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5";

/**
 * Asked before following a redirect. Returns the normalized URL to go to, or
 * null to stop there (out of scope, or robots.txt disallows it). Every hop is
 * a new request to the site, so the caller also applies the polite delay.
 * Both paths use it: the plain fetch for every redirect, the browser for every
 * redirect and every navigation the page's own script starts (ADR-007).
 */
export type BeforeRedirect = (url: string) => Promise<string | null>;

export interface FetchDeps {
  userAgent: string;
  renderer: BrowserRenderer;
  beforeRedirect: BeforeRedirect;
  /** The saved copy's ETag and Last-Modified (ADR-008): the site may answer 304, "not modified". */
  validators?: Validators | null;
}

/**
 * Downloads one page the way its site needs: a plain request, or the headless browser.
 *
 * The saved ETag and Last-Modified go out only on the plain path. On the
 * browser path they would describe the wrapper document, not the page its
 * script builds: Stanford's wrapper can stay the same while the course list
 * it loads changes, so a 304 there would hide a real change. Those pages are
 * compared by the hash of their cleaned content instead.
 */
export async function fetchPage(url: string, site: SiteConfig, deps: FetchDeps): Promise<FetchResult> {
  if (site.render === "browser") {
    return deps.renderer.render(url, {
      timeoutMs: site.fetchTimeoutMs,
      waitForSelector: site.waitForSelector,
      beforeRedirect: deps.beforeRedirect,
    });
  }
  return fetchStatic(url, {
    userAgent: deps.userAgent,
    timeoutMs: site.fetchTimeoutMs,
    beforeRedirect: deps.beforeRedirect,
    validators: deps.validators ?? null,
  });
}

/**
 * The conditional request headers: "send the page only if it changed since
 * this copy". A site that supports them answers 304 with no body when it
 * didn't. Pure, unit-tested.
 */
export function conditionalHeaders(validators: Validators | null | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (validators?.etag) headers["if-none-match"] = validators.etag;
  if (validators?.lastModified) headers["if-modified-since"] = validators.lastModified;
  return headers;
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
  options: { userAgent: string; timeoutMs: number; beforeRedirect: BeforeRedirect; validators?: Validators | null },
): Promise<FetchResult> {
  const startedAt = Date.now();
  // On every hop: the validators came from the document the redirects led to
  // last time, and a redirect itself ignores them.
  const conditional = conditionalHeaders(options.validators);
  let current = url;
  for (let redirects = 0; ; redirects++) {
    log.debug("GET", { url: current, redirects, ...conditional });
    const response = await fetch(current, {
      redirect: "manual",
      headers: { "user-agent": options.userAgent, accept: ACCEPT_HTML, ...conditional },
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

/**
 * Adds <base href="url"> to a page that arrived under another address, so its
 * relative links, scripts and styles resolve against where it really came
 * from. Pure: no browser, unit-tested on strings. A page that already has a
 * <base> is left alone.
 */
export function withBaseHref(html: string, url: string): string {
  if (/<base\s[^>]*href\s*=/i.test(html)) return html;
  const tag = `<base href="${url.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">`;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (!head) return tag + html;
  const at = head.index + head[0].length;
  return html.slice(0, at) + tag + html.slice(at);
}

/** Headers that describe the original bytes; dropped when we hand the browser a body we read ourselves. */
const BODY_HEADERS = new Set(["content-length", "content-encoding", "transfer-encoding"]);

function headersWithout(headers: Record<string, string>, drop: (name: string) => boolean): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !drop(name.toLowerCase())));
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
export interface RenderOptions {
  timeoutMs: number;
  waitForSelector?: string;
  /** The plain fetch's check (scope + robots.txt), asked before every hop after the first request. */
  beforeRedirect: BeforeRedirect;
}

/** What happened on the way to one rendered page. */
interface Navigation {
  /** False until the page we asked for has been requested. */
  started: boolean;
  /** Where the main frame's last document came from. */
  finalUrl: string;
  redirects: number;
  /** The last document fetched for the main frame, as the server sent it. */
  lastDocument: { url: string; status: number; headers: Record<string, string>; body: string } | null;
  /** The address we refused to go to, if any: the page stays where it was. */
  blocked: string | null;
  /** Why fetching a hop failed (a timeout, a refused connection, too many redirects). */
  failure: unknown;
  /** Called once when a hop is refused, so nobody waits for content that won't come. */
  onBlocked: () => void;
}

export class BrowserRenderer {
  private browser: Promise<Browser> | undefined;

  constructor(private readonly userAgent: string) {}

  async render(url: string, options: RenderOptions): Promise<FetchResult> {
    const startedAt = Date.now();
    const browser = await this.getBrowser();
    // A fresh context per page: no cookies or storage carried from one page to the next.
    const context = await browser.newContext({ userAgent: this.userAgent });
    let onBlocked = (): void => {};
    const blocked = new Promise<void>((resolve) => {
      onBlocked = resolve;
    });
    const nav: Navigation = {
      started: false,
      finalUrl: url,
      redirects: 0,
      lastDocument: null,
      blocked: null,
      failure: null,
      onBlocked: () => onBlocked(),
    };
    try {
      const page = await context.newPage();
      await page.route("**/*", (route) => this.routeRequest(route, page, nav, options));
      log.debug("rendering", { url, timeoutMs: options.timeoutMs });

      let response: BrowserResponse | null = null;
      try {
        response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: options.timeoutMs });
      } catch (error) {
        // The real reason first: "net::ERR_FAILED" from the browser says less than the hop that failed.
        if (nav.failure) throw nav.failure;
        if (!nav.blocked) throw error;
      }

      if (options.waitForSelector && !nav.blocked) {
        try {
          await Promise.race([page.waitForSelector(options.waitForSelector, { timeout: options.timeoutMs }), blocked]);
        } catch {
          // Keep what is there: a page without results is still a page.
          log.warn("expected content never appeared; keeping the page as it is", { url, selector: options.waitForSelector });
        }
      }
      if (nav.failure) throw nav.failure;
      if (nav.blocked) return keptAsItWas(url, nav, startedAt);

      const headers = response?.headers() ?? {};
      const result: FetchResult = {
        requestedUrl: url,
        finalUrl: nav.finalUrl,
        status: response?.status() ?? 0,
        contentType: headers["content-type"] ?? null,
        etag: headers["etag"] ?? null,
        lastModified: headers["last-modified"] ?? null,
        retryAfter: headers["retry-after"] ?? null,
        body: await page.content(),
        fetchedAt: new Date(startedAt),
        durationMs: Date.now() - startedAt,
        mode: "browser",
        redirects: nav.redirects,
      };
      log.debug("rendered", { url, finalUrl: result.finalUrl, status: result.status, redirects: result.redirects, ms: result.durationMs });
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

  /**
   * Every request the page makes passes here. The main frame's navigations
   * (the page itself, its redirects, and any navigation its own script
   * starts) go through followNavigation(); everything else is filtered.
   */
  private async routeRequest(route: Route, page: Page, nav: Navigation, options: RenderOptions): Promise<void> {
    const request = route.request();
    const isPage = request.isNavigationRequest() && request.frame() === page.mainFrame();
    try {
      if (isPage) await this.followNavigation(route, nav, options);
      else await this.filterRequest(route);
    } catch (error) {
      log.warn("browser request failed", { url: request.url(), error });
      if (isPage) nav.failure ??= error;
      await route.abort("failed").catch(() => {});
    }
  }

  /**
   * The browser would follow redirects on its own, and Playwright doesn't show
   * them to page.route(): each hop would go out unchecked. So the page's
   * request is made here with redirects off, and every Location is put through
   * the same beforeRedirect() the plain fetch uses, before the next request
   * leaves. The browser gets the final document; if a hop is refused, it gets
   * the redirect without its Location and stops there, like the plain fetch.
   */
  private async followNavigation(route: Route, nav: Navigation, options: RenderOptions): Promise<void> {
    const requested = route.request().url();
    let current = requested;
    if (nav.started) {
      // A navigation the page's own script started: checked like any other hop.
      if ((await options.beforeRedirect(current)) === null) {
        log.info("navigation not followed (out of scope or disallowed)", { from: nav.finalUrl, to: current });
        nav.blocked = current;
        nav.onBlocked();
        await route.abort("blockedbyclient");
        return;
      }
    }
    nav.started = true;

    for (let redirects = 0; ; redirects++) {
      log.debug("GET (browser)", { url: current, redirects });
      const response = await route.fetch({ url: current, maxRedirects: 0, timeout: options.timeoutMs });
      const headers = response.headers();
      const location = headers["location"];
      if (isRedirect(response.status()) && location) {
        const target = new URL(location, current).toString();
        if (redirects >= MAX_REDIRECTS) {
          throw new Error(`more than ${MAX_REDIRECTS} redirects, last one to ${target}`);
        }
        const next = await options.beforeRedirect(target);
        if (next === null) {
          log.info("redirect not followed (out of scope or disallowed)", { from: current, to: target, status: response.status() });
          nav.finalUrl = current;
          nav.lastDocument = { url: current, status: response.status(), headers, body: "" };
          nav.blocked = target;
          nav.onBlocked();
          await route.fulfill({
            status: response.status(),
            headers: headersWithout(headers, (name) => name === "location" || BODY_HEADERS.has(name)),
            body: "",
          });
          return;
        }
        log.debug("following redirect", { from: current, to: next, status: response.status() });
        nav.redirects++;
        current = next;
        continue;
      }

      const body = await response.text();
      nav.finalUrl = current;
      nav.lastDocument = { url: current, status: response.status(), headers, body };
      await route.fulfill({
        status: response.status(),
        headers: headersWithout(headers, (name) => BODY_HEADERS.has(name)),
        // The document arrives under the first address; <base> keeps its relative links right.
        body: current === requested ? body : withBaseHref(body, current),
      });
      return;
    }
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

/**
 * The result when a hop was refused: the last document the server sent, as it
 * sent it (no scripts run on it), and where we stopped. The same outcome as the
 * plain fetch stopping at a refused redirect.
 */
function keptAsItWas(url: string, nav: Navigation, startedAt: number): FetchResult {
  const doc = nav.lastDocument;
  log.warn("page kept as it was before a refused hop", { url, stoppedAt: doc?.url ?? url, refused: nav.blocked });
  return {
    requestedUrl: url,
    finalUrl: doc?.url ?? url,
    status: doc?.status ?? 0,
    contentType: doc?.headers["content-type"] ?? null,
    etag: doc?.headers["etag"] ?? null,
    lastModified: doc?.headers["last-modified"] ?? null,
    retryAfter: doc?.headers["retry-after"] ?? null,
    body: doc?.body ?? "",
    fetchedAt: new Date(startedAt),
    durationMs: Date.now() - startedAt,
    mode: "browser",
    redirects: nav.redirects,
  };
}
