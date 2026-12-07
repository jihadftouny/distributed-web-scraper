import { createLogger } from "../shared/logger.js";
import { FetchFailure, isNetworkError, isRetryableStatus, parseRetryAfterMs, type RetryPolicy } from "./backoff.js";
import { buildDocuments } from "./documents.js";
import { validateDocument } from "./documentSchema.js";
import type { DocumentStore } from "./documentStore.js";
import { fetchPage, type BrowserRenderer } from "./fetcher.js";
import type { Frontier } from "./frontier.js";
import { normalizeUrl } from "./normalize.js";
import { parsePage } from "./parse.js";
import type { RateLimiter } from "./ratelimit.js";
import type { RobotsCache } from "./robots.js";
import { checkScope } from "./scope.js";
import type { PageStore } from "./store.js";
import type { CrawlMode, FetchResult, FrontierEntry, ParsedPage, SiteConfig, Validators } from "./types.js";

const log = createLogger("crawler");

/** Everything one crawl needs, passed in rather than created here, so each piece can be swapped (Redis frontier in M3) or faked in tests. */
export interface CrawlContext {
  site: SiteConfig;
  /** ADR-018: incremental sends back the saved ETag / Last-Modified; full downloads every page again. */
  mode: CrawlMode;
  userAgent: string;
  frontier: Frontier;
  robots: RobotsCache;
  /** The shared per-site rate limit (a token bucket in Redis). */
  limiter: RateLimiter;
  /** How retries are decided; crawlOne uses it to cap a Retry-After pause. */
  retryPolicy: RetryPolicy;
  renderer: BrowserRenderer;
  /** Raw pages (one row per URL). */
  store: PageStore;
  /** Cleaned documents: versions, removals, rejections (ADR-008 to 010). */
  documents: DocumentStore;
  stats: CrawlStats;
  /**
   * Phase 2 re-indexing: called after a document gets a new version, so the
   * worker queues that version's index jobs (only the page that changed is
   * re-chunked and re-embedded). Absent in the CLI and the tests.
   */
  onNewVersion?: (site: string, documentKey: string, version: number) => Promise<void>;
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
  /** The site answered 304: nothing downloaded, the saved copy read again. */
  notModified: number;
  newVersions: number;
  /** Documents whose hash matched their latest version: no new version. */
  unchanged: number;
  /** Documents marked removed (the site answered 404 or 410). */
  removed: number;
  /** Documents that failed validation: not saved, rejection recorded. */
  rejected: number;
}

export function newCrawlStats(): CrawlStats {
  return {
    fetched: 0, saved: 0, failed: 0, robotsBlocked: 0, unparsable: 0, outOfScope: {}, linksFound: 0, linksQueued: 0, nofollowPages: 0,
    notModified: 0, newVersions: 0, unchanged: 0, removed: 0, rejected: 0,
  };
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
 * Everything that happens to one URL: check, wait, fetch, save the raw page,
 * clean it into documents and save their versions, queue the new links. In
 * M3 each queue job runs exactly this function.
 *
 * Throws a FetchFailure when the fetch should be tried again later (a network
 * error, 429, 5xx). It doesn't retry by itself: the runner around it decides
 * (runWithRetries in a single process; the queue from M3), with the same
 * decideRetry(). Every attempt goes through the rate limit again.
 *
 * Safe to run twice (ADR-004): the raw row is updated in place, and a
 * document's version is written only when its hash differs from the latest
 * one, so a rerun of the same page adds nothing.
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

  const validators = await validatorsToSend(entry.url, ctx);

  let page: FetchResult;
  try {
    page = await fetchPage(entry.url, ctx.site, {
      userAgent: ctx.userAgent,
      renderer: ctx.renderer,
      validators,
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
    crawlMode: ctx.mode,
    depth: entry.depth,
    ...(page.finalUrl !== entry.url ? { finalUrl: page.finalUrl } : {}),
  });

  // The page as it stands now: what was just downloaded, or, on a 304, the
  // saved copy the site says is still current.
  let content = page;
  if (page.status === 304) {
    const saved = await ctx.store.loadPage(entry.url);
    if (saved === null) {
      log.warn("304 (not modified) but no saved copy to read; nothing more to do", { url: entry.url });
      return;
    }
    ctx.stats.notModified++;
    log.info("not modified (304): nothing downloaded; the saved copy is read again", { url: entry.url, savedAt: saved.fetchedAt });
    content = saved;
  } else {
    await ctx.store.savePage(ctx.site.id, page);
    ctx.stats.saved++;
  }

  if (content.status === 404 || content.status === 410) {
    await recordRemoval(entry.url, content.status, page.fetchedAt, ctx);
    return;
  }
  if (content.status < 200 || content.status >= 300 || !isHtml(content.contentType)) {
    log.debug("not parsed (not a successful HTML page)", { url: entry.url, status: content.status, contentType: content.contentType });
    return;
  }
  const parsed = parsePage(content.body, content.finalUrl, ctx.site);
  // Read again even on a 304: the content is the same, so every document
  // comes out "unchanged" and nothing is written. It also closes a gap: a
  // worker killed after saving the raw page but before its versions gets a
  // 304 on the rerun, and the versions are still written. And after a change
  // to the cleaning code, every page gets its new version (ADR-008).
  await saveDocuments(entry.url, content, parsed, page.fetchedAt, ctx);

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

/**
 * What to send back about our saved copy of the page.
 *
 * Incremental (ADR-008): the ETag and Last-Modified the site gave last time,
 * so it may answer 304, "not modified", instead of sending the page again.
 * Full (ADR-018): nothing, so the site sends the whole page again; the saved
 * copy isn't even looked up. The hash of the cleaned content still decides
 * whether that makes a new version.
 */
async function validatorsToSend(url: string, ctx: CrawlContext): Promise<Validators | null> {
  if (ctx.mode === "full") {
    log.debug("full crawl: the saved ETag and Last-Modified are not sent; the page is downloaded again", { url, crawlMode: ctx.mode });
    return null;
  }
  const validators = await ctx.store.savedValidators(url);
  if (validators) log.debug("incremental crawl: sending back the saved ETag and Last-Modified (the page only if it changed)", { url, crawlMode: ctx.mode, ...validators });
  else log.debug("incremental crawl: no saved ETag or Last-Modified for this page; a plain request", { url, crawlMode: ctx.mode });
  return validators;
}

/**
 * Cleans the page into its documents (one, or one per Stanford course),
 * validates each one, and saves a new version of those whose content changed.
 * An invalid document is not saved; the rejection is logged and saved.
 */
async function saveDocuments(url: string, content: FetchResult, parsed: ParsedPage, crawledAt: Date, ctx: CrawlContext): Promise<void> {
  const documents = buildDocuments({ html: content.body, url, finalUrl: content.finalUrl, crawledAt, parsed }, ctx.site);
  const counts = { found: documents.length, newVersions: 0, unchanged: 0, rejected: 0 };
  for (const doc of documents) {
    const check = validateDocument(doc, ctx.site);
    if (!check.ok) {
      counts.rejected++;
      ctx.stats.rejected++;
      log.warn("document rejected (not saved)", { url, key: doc.documentKey, reason: check.reason });
      await ctx.documents.saveRejection({ site: ctx.site.id, url, documentKey: doc.documentKey, reason: check.reason, contentHash: doc.contentHash, rejectedAt: crawledAt });
      continue;
    }
    const saved = await ctx.documents.saveVersion(doc);
    if (saved.outcome === "new-version") {
      counts.newVersions++;
      ctx.stats.newVersions++;
      log.info("new version", { url, key: doc.documentKey, version: saved.version, blocks: doc.blocks.length, links: doc.links.length });
      if (ctx.onNewVersion) await ctx.onNewVersion(doc.site, doc.documentKey, saved.version);
    } else if (saved.outcome === "unchanged") {
      counts.unchanged++;
      ctx.stats.unchanged++;
      log.debug("unchanged: same hash as the latest version, no new version", { url, key: doc.documentKey, version: saved.version });
    }
  }
  log.info("documents", { url, ...counts });
}

/**
 * The site says the page is gone (404 or 410): the document stored under
 * this URL gets a new version marked removed. Nothing is deleted; old
 * versions stay as they were (ADR-008). A URL with no saved document (a
 * Stanford results page: its courses are keyed by course code) marks nothing.
 */
async function recordRemoval(url: string, status: number, at: Date, ctx: CrawlContext): Promise<void> {
  const result = await ctx.documents.markRemoved(ctx.site.id, url, at);
  if (result.outcome === "marked-removed") {
    ctx.stats.removed++;
    log.info("gone: marked removed (a new version; the old ones are kept)", { url, status, version: result.version });
  } else if (result.outcome === "already-removed") {
    log.info("still gone: already marked removed", { url, status, version: result.version });
  } else if (result.outcome === "never-saved") {
    log.info("not found, and no document was ever saved under this URL: nothing to mark", { url, status });
  }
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
