import robotsParser from "robots-parser";

import { createLogger } from "../shared/logger.js";

const log = createLogger("robots");

/** The answer for one site: may we fetch this URL, and did the site ask for a delay? */
export interface RobotsRules {
  isAllowed(url: string): boolean;
  /** The site's Crawl-delay, in ms, if it set one. */
  crawlDelayMs: number | undefined;
  /** Where these rules came from, for the logs. */
  source: "robots.txt" | "none (4xx: all allowed)" | "unreachable (all disallowed)";
}

/**
 * Pure: turn a robots.txt body into rules for our user agent. The matching
 * (groups per user agent, * and $ wildcards, longest rule wins) is done by the
 * robots-parser library, which follows the robots.txt standard (RFC 9309).
 */
export function rulesFromRobotsTxt(robotsUrl: string, body: string, userAgent: string): RobotsRules {
  const robots = robotsParser(robotsUrl, body);
  const delaySeconds = robots.getCrawlDelay(userAgent);
  return {
    // undefined means the URL is on another host than this robots.txt: not ours to allow.
    isAllowed: (url) => robots.isAllowed(url, userAgent) ?? false,
    crawlDelayMs: delaySeconds === undefined ? undefined : delaySeconds * 1000,
    source: "robots.txt",
  };
}

/** RFC 9309: a 4xx for robots.txt (usually 404) means there are no rules: everything is allowed. */
export const ALLOW_ALL: RobotsRules = { isAllowed: () => true, crawlDelayMs: undefined, source: "none (4xx: all allowed)" };

/** RFC 9309: if robots.txt can't be read (5xx, network error), assume everything is disallowed. */
export const DISALLOW_ALL: RobotsRules = { isAllowed: () => false, crawlDelayMs: undefined, source: "unreachable (all disallowed)" };

export type HttpGetText = (url: string, options: { userAgent: string; timeoutMs: number }) => Promise<{ status: number; body: string }>;

export interface RobotsCacheDeps {
  userAgent: string;
  timeoutMs: number;
  /** How robots.txt is downloaded (injected, so tests don't touch the network). */
  httpGet: HttpGetText;
  /** Called before the robots.txt request, so it goes through the polite delay too. */
  beforeRequest?: (url: string) => Promise<void>;
}

/**
 * Downloads each site's robots.txt once and keeps the rules in memory.
 * A class because it remembers things between calls (the rules per site).
 */
export class RobotsCache {
  /**
   * The cache holds the PROMISE of the rules, stored before the download
   * finishes. If two URLs of a new site are checked at the same time, the
   * second finds the first one's download in the cache and waits for it,
   * instead of starting a second download (check-and-add with no await between).
   */
  private readonly rulesByOrigin = new Map<string, Promise<RobotsRules>>();

  constructor(private readonly deps: RobotsCacheDeps) {}

  async isAllowed(url: string): Promise<boolean> {
    const rules = await this.rulesFor(url);
    const allowed = rules.isAllowed(url);
    if (!allowed) log.debug("disallowed", { url, rules: rules.source });
    return allowed;
  }

  async crawlDelayMs(url: string): Promise<number | undefined> {
    return (await this.rulesFor(url)).crawlDelayMs;
  }

  private rulesFor(url: string): Promise<RobotsRules> {
    const origin = new URL(url).origin;
    let rules = this.rulesByOrigin.get(origin);
    if (!rules) {
      rules = this.load(origin);
      this.rulesByOrigin.set(origin, rules);
    }
    return rules;
  }

  private async load(origin: string): Promise<RobotsRules> {
    const robotsUrl = `${origin}/robots.txt`;
    log.info("loading robots.txt", { url: robotsUrl });
    try {
      await this.deps.beforeRequest?.(robotsUrl);
      const { status, body } = await this.deps.httpGet(robotsUrl, {
        userAgent: this.deps.userAgent,
        timeoutMs: this.deps.timeoutMs,
      });
      if (status >= 200 && status < 300) {
        const rules = rulesFromRobotsTxt(robotsUrl, body, this.deps.userAgent);
        log.info("robots.txt loaded", { url: robotsUrl, status, bytes: body.length, crawlDelayMs: rules.crawlDelayMs });
        return rules;
      }
      if (status >= 400 && status < 500) {
        log.info("no robots.txt: every path allowed", { url: robotsUrl, status });
        return ALLOW_ALL;
      }
      log.warn("robots.txt unavailable: treating every path as disallowed", { url: robotsUrl, status });
      return DISALLOW_ALL;
    } catch (error) {
      log.warn("robots.txt request failed: treating every path as disallowed", { url: robotsUrl, error });
      return DISALLOW_ALL;
    }
  }
}
