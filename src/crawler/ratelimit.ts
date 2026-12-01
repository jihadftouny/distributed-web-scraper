import type { Redis } from "ioredis";

import { createLogger } from "../shared/logger.js";

const log = createLogger("ratelimit");

/**
 * The per-site rate limit, as the crawler sees it. Everything that sends a
 * request to a site (pages, redirects, robots.txt) waits its turn here first.
 */
export interface RateLimiter {
  /** Waits until this host may receive one more request. Returns how long it waited, in ms. */
  waitTurn(host: string, minIntervalMs: number): Promise<number>;
  /** The site said "slow down" (Retry-After): no request to this host, from any worker, for `ms`. */
  pauseHost(host: string, ms: number): Promise<void>;
}

/**
 * Take one token, or say how long until there is one. ONE script, so Redis
 * runs the check ("is there a token?") and the take ("remove it") as a single
 * step: no other worker's command can run between them. Split into two
 * commands (GET, then DECR), two workers can both see the last token and both
 * take it: the "two servers, one token" race.
 *
 * KEYS[1]  the host's bucket (a hash: tokens, ts, paused_until)
 * ARGV[1]  capacity: the most tokens the bucket holds (1 = no bursts)
 * ARGV[2]  refill: ms per token (the site's minimum gap between requests)
 * ARGV[3]  idle expiry, ms: an unused bucket is deleted (a deleted bucket is a full one)
 * returns  0 = token taken, send the request; n > 0 = no token, ask again in n ms
 *
 * Time comes from Redis (TIME), not from the caller: every worker shares one
 * clock, so a container whose clock runs a little fast can't jump the queue.
 */
const TAKE_TOKEN_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local capacity = tonumber(ARGV[1])
local interval = tonumber(ARGV[2])
local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts', 'paused_until')
local tokens = tonumber(state[1]) or capacity
local ts = tonumber(state[2]) or now
local paused_until = tonumber(state[3]) or 0

if now < paused_until then
  return paused_until - now
end

-- Refill: one token per interval since the last update, never above capacity.
if now > ts then
  tokens = math.min(capacity, tokens + (now - ts) / interval)
  ts = now
end

local wait = 0
if tokens >= 1 then
  tokens = tokens - 1
else
  wait = math.ceil((1 - tokens) * interval)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', ts)
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return wait
`;

/**
 * Retry-After: block the host for ARGV[1] ms, for every worker. The bucket is
 * also emptied, with its clock set to the end of the pause, so refilling only
 * starts once the pause is over: the first request after it still waits one gap.
 */
const PAUSE_HOST_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local until_ms = now + tonumber(ARGV[1])
local current = tonumber(redis.call('HGET', KEYS[1], 'paused_until')) or 0
if until_ms > current then
  redis.call('HSET', KEYS[1], 'paused_until', until_ms, 'tokens', '0', 'ts', until_ms)
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]) + 60000)
end
return math.max(until_ms, current) - now
`;

interface BucketCommands {
  takeToken(key: string, capacity: number, intervalMs: number, idleExpiryMs: number): Promise<number>;
  pauseBucket(key: string, ms: number): Promise<number>;
}

export interface TokenBucketOptions {
  /** Tokens the bucket holds at most. 1 = never two requests closer than one gap. */
  capacity?: number;
  /** Key prefix, so tests can use their own buckets. */
  keyPrefix?: string;
  /** Injected so tests can run without real waiting. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/**
 * The shared rate limit: one token bucket per host, in Redis, used by every
 * worker. With 8 workers and a 1 s gap, the site still gets at most one
 * request per second in total, not 8 (the brief's example).
 *
 * A class because it holds a Redis connection and the loaded scripts.
 */
export class RedisTokenBucket implements RateLimiter {
  private readonly commands: BucketCommands;
  private readonly capacity: number;
  private readonly keyPrefix: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(redis: Redis, options: TokenBucketOptions = {}) {
    this.capacity = options.capacity ?? 1;
    this.keyPrefix = options.keyPrefix ?? "crawler:bucket:";
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    // defineCommand sends the script once and then calls it by its hash (EVALSHA).
    // Defining it again on the same connection is harmless: same name, same script.
    redis.defineCommand("takeToken", { numberOfKeys: 1, lua: TAKE_TOKEN_LUA });
    redis.defineCommand("pauseBucket", { numberOfKeys: 1, lua: PAUSE_HOST_LUA });
    this.commands = redis as unknown as BucketCommands;
  }

  /** One try, no waiting: 0 if a token was taken, otherwise the ms until the next one. */
  async tryTake(host: string, minIntervalMs: number): Promise<number> {
    const idleExpiryMs = Math.max(60_000, minIntervalMs * this.capacity * 2);
    return Number(await this.commands.takeToken(this.key(host), this.capacity, minIntervalMs, idleExpiryMs));
  }

  async waitTurn(host: string, minIntervalMs: number): Promise<number> {
    const startedAt = Date.now();
    for (let tries = 1; ; tries++) {
      const waitMs = await this.tryTake(host, minIntervalMs);
      if (waitMs === 0) {
        const waited = Date.now() - startedAt;
        if (waited > 0) log.debug("token taken", { host, waitedMs: waited, tries });
        return waited;
      }
      // A little jitter so the workers that were told "wait 1000 ms" don't
      // all ask again in the same millisecond (correctness doesn't need it:
      // the script is atomic; it only spreads the load on Redis).
      const jitterMs = Math.round(this.random() * Math.min(50, waitMs / 10));
      log.debug("no token yet", { host, waitMs, jitterMs, tries });
      await this.sleep(waitMs + jitterMs);
    }
  }

  async pauseHost(host: string, ms: number): Promise<void> {
    const pausedFor = Number(await this.commands.pauseBucket(this.key(host), Math.max(0, Math.round(ms))));
    log.warn("host paused for every worker (Retry-After)", { host, ms: pausedFor });
  }

  private key(host: string): string {
    return `${this.keyPrefix}${host}`;
  }
}
