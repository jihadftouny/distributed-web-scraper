import { createLogger } from "../shared/logger.js";
import { FetchFailure, isNetworkError, isRetryableStatus, parseRetryAfterMs, type RetryPolicy } from "./backoff.js";
import { fetchPage, type BrowserRenderer } from "./fetcher.js";
import type { Frontier } from "./frontier.js";
import { normalizeUrl } from "./normalize.js";
import { parsePage } from "./parse.js";
import type { RateLimiter } from "./ratelimit.js";
import type { RobotsCache } from "./robots.js";
import { checkScope } from "./scope.js";
import type { PageStore } from "./store.js";
import type { FetchResult, FrontierEntry, SiteConfig } from "./types.js";

const log = createLogger("crawler");

/** Everything one crawl needs, passed in rather than created here, so each piece can be swapped (Redis frontier in M3) or faked in tests. */
export interface CrawlContext {
  site: SiteConfig;
  userAgent: string;
  frontier: Frontier;
  robots: RobotsCache;
  /** The shared per-site rate limit (a token bucket in Redis). */
  limiter: RateLimiter;
  /** How retries are decided; crawlOne uses it to cap a Retry-After pause. */
  retryPolicy: RetryPolicy;
  renderer: BrowserRenderer;
  store: PageStore;
  stats: CrawlStats;
}

export interface CrawlStats {
  fetched: number;
  saved: number;
  failed: number;
  robotsBlocked: number;
  unparsable: number;
  outOfScope: Record<string, number>;
  linksFound: number;
  linksQueued: number;
  nofollowPages: number;
}

export function newCrawlStats(): CrawlStats {
  return { fetched: 0, saved: 0, failed: 0, robotsBlocked: 0, unparsable: 0, outOfScope: {}, linksFound: 0, linksQueued: 0, nofollowPages: 0 };
}

/**
 * The gate every URL passes before it may be queued or followed:
 * normalize, then scope, then robots.txt. Returns the normalized URL, or null
 * (and counts why). Scope comes before robots so we never download the
 * robots.txt of a site we aren't crawling.
 */
export async function admitUrl(rawUrl: string, ctx: CrawlContext, base?: string): Promise<string | null> {
  const url = normalizeUrl(rawUrl, base, { lowercasePath: ctx.site.lowercasePath, forceHttps: ctx.site.forceHttps });
  if (url === null) {
    ctx.stats.unparsable++;
    log.debug("not a crawlable URL", { rawUrl });
    return null;
  }
  const scope = checkScope(url, ctx.site);
  if (!scope.inScope) {
    ctx.stats.outOfScope[scope.reason] = (ctx.stats.outOfScope[scope.reason] ?? 0) + 1;
    log.debug("out of scope", { url, reason: scope.reason });
    return null;
  }
  if (!(await ctx.robots.isAllowed(url))) {
    // debug, not info: refused URLs aren't marked seen, so the same menu link
    // is refused again on every page. The end-of-crawl summary has the count.
    ctx.stats.robotsBlocked++;
    log.debug("robots.txt disallows; not queued", { url });
    return null;
  }
  return url;
}

/**
 * Everything that happens to one URL: check, wait, fetch, save, parse, queue
 * the new links. In M3 each queue job runs exactly this function.
 *
 * Throws a FetchFailure when the fetch should be tried again later (a network
 * error, 429, 5xx). It doesn't retry by itself: the runner around it decides
 * (runWithRetries in a single process; the queue from M3), with the same
 * decideRetry(). Every attempt goes through the rate limit again.
 */
export async function crawlOne(entry: FrontierEntry, ctx: CrawlContext): Promise<void> {
  // Checked again right before fetching (the brief: check every URL before
  // fetching). Free after the first call per site: the rules are cached.
  if (!(await ctx.robots.isAllowed(entry.url))) {
    ctx.stats.robotsBlocked++;
    log.info("robots.txt disallows; skipped", { url: entry.url });
    return;
  }
  await waitPolitely(entry.url, ctx);

  let page: FetchResult;
  try {
    page = await fetchPage(entry.url, ctx.site, {
      userAgent: ctx.userAgent,
      renderer: ctx.renderer,
      beforeRedirect: async (target) => {
        const next = await admitUrl(target, ctx);
        if (next !== null) await waitPolitely(next, ctx);
        return next;
      },
    });
  } catch (error) {
    if (isNetworkError(error)) {
      log.warn("network error", { url: entry.url, error });
      throw new FetchFailure(entry.url, { network: true }, `network error: ${error instanceof Error ? error.message : String(error)}`);
    }
    throw error;
  }

  if (isRetryableStatus(page.status)) {
    const retryAfterMs = parseRetryAfterMs(page.retryAfter, Date.now());
    if (retryAfterMs !== null && retryAfterMs > 0) {
      // The site asked everyone to slow down, not just this request: pause the
      // host for every worker (capped, so one header can't stop a site for hours).
      await ctx.limiter.pauseHost(new URL(entry.url).host, Math.min(retryAfterMs, ctx.retryPolicy.maxRetryAfterMs));
    }
    log.warn("temporary failure from the site", { url: entry.url, status: page.status, retryAfter: page.retryAfter });
    throw new FetchFailure(entry.url, { status: page.status, retryAfterMs }, `HTTP ${page.status}`);
  }
  ctx.stats.fetched++;
  log.info("fetched", {
    url: entry.url,
    status: page.status,
    bytes: page.body.length,
    ms: page.durationMs,
    mode: page.mode,
    depth: entry.depth,
    ...(page.finalUrl !== entry.url ? { finalUrl: page.finalUrl } : {}),
  });

  await ctx.store.savePage(ctx.site.id, page);
  ctx.stats.saved++;

  if (page.status < 200 || page.status >= 300 || !isHtml(page.contentType)) {
    log.debug("not parsed (not a successful HTML page)", { url: entry.url, status: page.status, contentType: page.contentType });
    return;
  }
  const parsed = parsePage(page.body, page.finalUrl, ctx.site);
  if (parsed.metaRobots.nofollow) {
    ctx.stats.nofollowPages++;
    log.info("page asks crawlers not to follow its links (meta robots nofollow)", { url: entry.url });
    return;
  }

  let queued = 0;
  for (const link of parsed.links) {
    const url = await admitUrl(link.href, ctx);
    if (url !== null && (await ctx.frontier.addIfNew(url, entry.depth + 1))) queued++;
  }
  ctx.stats.linksFound += parsed.links.length;
  ctx.stats.linksQueued += queued;
  log.info("links", { url: entry.url, title: parsed.title, found: parsed.links.length, queued, skipped: parsed.skippedLinks });
}

/** The site's own gap, or the robots.txt Crawl-delay if the site asks for a longer one. */
async function waitPolitely(url: string, ctx: CrawlContext): Promise<void> {
  const crawlDelayMs = (await ctx.robots.crawlDelayMs(url)) ?? 0;
  const intervalMs = Math.max(ctx.site.minIntervalMs, crawlDelayMs);
  await ctx.limiter.waitTurn(new URL(url).host, intervalMs);
}

function isHtml(contentType: string | null): boolean {
  return contentType !== null && contentType.toLowerCase().includes("html");
}
