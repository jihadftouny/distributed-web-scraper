import type { Queue } from "bullmq";
import type { Redis } from "ioredis";

import type { Frontier } from "../crawler/frontier.js";
import { createLogger } from "../shared/logger.js";
import { crawlKeys, jobIdFor, type CrawlInfo, type CrawlJobData } from "./crawlQueue.js";

const log = createLogger("frontier");

/**
 * Admit a URL into the crawl: check and add in ONE script.
 *   KEYS[1] the crawl's URL set   ARGV[1] the URL   ARGV[2] the page budget
 *   returns 1 = new (admitted), 0 = already admitted, -1 = budget used up
 * Two workers finding the same link at the same moment: Redis runs one script,
 * then the other, so exactly one of them gets 1.
 */
const ADMIT_LUA = `
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 1 then return 0 end
if redis.call('SCARD', KEYS[1]) >= tonumber(ARGV[2]) then return -1 end
redis.call('SADD', KEYS[1], ARGV[1])
return 1
`;

interface AdmitCommand {
  admitUrl(urlsKey: string, url: string, maxPages: number): Promise<number>;
}

/**
 * The frontier shared by every worker: the seen-set is a Redis set per crawl,
 * and a new URL becomes a job on the queue.
 *
 * The gap that would lose a URL: a worker admits a link (the set now says
 * "seen") and dies before the job is added. When the page that found the link
 * runs again (the queue gives the dead worker's job to another worker), its
 * links are all "already seen", so none would be queued: lost. Hence
 * `recovering`: when this job has been started before, links already seen
 * are added to the queue again. That is safe because a job's id comes from
 * its URL, so BullMQ ignores a job it already has.
 */
export class RedisFrontier implements Frontier {
  private readonly command: AdmitCommand;

  constructor(
    redis: Redis,
    private readonly queue: Queue<CrawlJobData>,
    private readonly crawl: CrawlInfo,
    private readonly options: { recovering: boolean } = { recovering: false },
  ) {
    redis.defineCommand("admitUrl", { numberOfKeys: 1, lua: ADMIT_LUA });
    this.command = redis as unknown as AdmitCommand;
  }

  async addIfNew(url: string, depth: number): Promise<boolean> {
    if (depth > this.crawl.maxDepth) {
      log.debug("refused: too deep", { url, depth, maxDepth: this.crawl.maxDepth });
      return false;
    }
    const result = Number(await this.command.admitUrl(crawlKeys(this.crawl.id).urls, url, this.crawl.maxPages));
    if (result === -1) {
      log.debug("refused: page budget used up", { url, maxPages: this.crawl.maxPages });
      return false;
    }
    if (result === 0 && !this.options.recovering) {
      log.debug("already seen", { url });
      return false;
    }
    await this.queue.add("page", { crawlId: this.crawl.id, siteId: this.crawl.siteId, url, depth }, { jobId: jobIdFor(this.crawl.id, url) });
    if (result === 0) {
      log.debug("re-added after a restart (ignored by the queue if the job exists)", { url });
      return false;
    }
    log.debug("queued", { url, depth });
    return true;
  }
}
