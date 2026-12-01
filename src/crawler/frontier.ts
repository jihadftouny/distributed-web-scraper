import { createLogger } from "../shared/logger.js";
import type { FrontierEntry } from "./types.js";

const log = createLogger("frontier");

/**
 * The frontier: the URLs found but not crawled yet, plus the seen-set.
 *
 * crawlOne() only ever calls addIfNew(). In one process the data lives in
 * memory (MemoryFrontier). With workers (M3), RedisFrontier implements the
 * same addIfNew() with SADD, and the job queue does the handing out, so the
 * crawler itself doesn't change.
 */
export interface Frontier {
  /**
   * Check and add in ONE step. Returns true if the URL is new (it is now
   * marked seen and queued), false if it was seen before or is too deep.
   *
   * Never split this into has() + add(): the gap between the two calls is a
   * race once several workers share the set (two workers both see "new" and
   * both crawl the page). In Redis this becomes one script that checks the
   * seen-set and the page limit and adds the URL (ADMIT_LUA in
   * src/queue/redisFrontier.ts); Redis runs one script at a time.
   */
  addIfNew(url: string, depth: number): Promise<boolean>;
}

/**
 * The single-process frontier also hands out the work itself. With workers,
 * the queue does that (a worker receives a job instead of asking next()),
 * which is why next() isn't part of the shared interface.
 */
export interface LocalFrontier extends Frontier {
  /** The next URL to crawl, breadth-first; null when the queue is empty or the page budget is used up. */
  next(): Promise<FrontierEntry | null>;
}

export interface FrontierLimits {
  /** Clicks away from a start URL (start URLs are depth 0). */
  maxDepth: number;
  /** URLs handed out for crawling, at most. */
  maxPages: number;
}

export class MemoryFrontier implements LocalFrontier {
  private readonly seen = new Set<string>();
  private readonly queue: FrontierEntry[] = [];
  /** Index of the next entry to hand out: reading by index avoids shifting the whole array each time. */
  private head = 0;
  private handedOut = 0;
  private budgetLogged = false;

  constructor(private readonly limits: FrontierLimits) {
    log.debug("created", { maxDepth: limits.maxDepth, maxPages: limits.maxPages });
  }

  async addIfNew(url: string, depth: number): Promise<boolean> {
    if (depth > this.limits.maxDepth) {
      log.debug("refused: too deep", { url, depth, maxDepth: this.limits.maxDepth });
      return false;
    }
    // The check and the add sit together with no await between them. One
    // thread runs this JavaScript and only switches to other code at an
    // await, so no other caller can run in between: two callers can never
    // both get true for the same URL.
    if (this.seen.has(url)) {
      log.debug("already seen", { url });
      return false;
    }
    this.seen.add(url);
    this.queue.push({ url, depth });
    log.debug("added", { url, depth, queued: this.queue.length - this.head });
    return true;
  }

  async next(): Promise<FrontierEntry | null> {
    if (this.handedOut >= this.limits.maxPages) {
      if (!this.budgetLogged) {
        log.info("page budget used up", { maxPages: this.limits.maxPages, stillQueued: this.queue.length - this.head });
        this.budgetLogged = true;
      }
      return null;
    }
    const entry = this.queue[this.head];
    if (!entry) {
      log.debug("queue empty");
      return null;
    }
    this.head++;
    this.handedOut++;
    log.debug("next", { url: entry.url, depth: entry.depth, handedOut: this.handedOut });
    return entry;
  }

  /** Counts for the end-of-crawl summary. */
  stats(): { seen: number; handedOut: number; stillQueued: number } {
    return { seen: this.seen.size, handedOut: this.handedOut, stillQueued: this.queue.length - this.head };
  }
}
