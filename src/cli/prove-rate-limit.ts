import { parseArgs } from "node:util";

import { Redis } from "ioredis";

import { RedisTokenBucket } from "../crawler/ratelimit.js";
import { loadConfig } from "../shared/config.js";
import { createLogger, setLogLevel } from "../shared/logger.js";
import { startTestServer, type RequestRecord } from "../testserver/server.js";

/**
 * Proof for M2: 8 concurrent fetchers against the local test site stay at or
 * under the configured rate in total.
 *
 *   npm run prove:rate -- [--fetchers 8] [--gap-ms 250] [--requests 24]
 *
 * Two runs, same fetchers, same test server:
 *   1. shared:  every fetcher takes its turn from the one Redis token bucket
 *   2. private: every fetcher keeps its own gap (the M1 placeholder, and the
 *               brief's "delay inside each worker"), shown for contrast
 * The server records when each request arrived; the numbers come from there,
 * not from the fetchers' own clocks.
 */

const log = createLogger("prove-rate");

interface RunResult {
  requests: number;
  seconds: number;
  perSecond: number;
  minGapMs: number;
  maxInAnyWindow: number;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      fetchers: { type: "string", default: "8" },
      "gap-ms": { type: "string", default: "250" },
      requests: { type: "string", default: "24" },
    },
  });
  const fetchers = Number(values.fetchers);
  const gapMs = Number(values["gap-ms"]);
  const total = Number(values.requests);
  const config = loadConfig();
  setLogLevel(config.LOG_LEVEL);

  const server = await startTestServer({ pages: 1000 });
  const host = new URL(server.url).host;
  const connections: Redis[] = [];
  log.info("proof starting", { fetchers, gapMs, requests: total, limitPerSecond: 1000 / gapMs, testSite: server.url });

  try {
    // Run 1: one shared bucket. Each fetcher has its own Redis connection, as separate workers would.
    const prefix = `prove:${Date.now()}:`;
    const buckets = Array.from({ length: fetchers }, () => {
      const redis = new Redis(config.REDIS_URL);
      connections.push(redis);
      return new RedisTokenBucket(redis, { keyPrefix: prefix });
    });
    server.reset();
    await runFetchers(fetchers, total, server.url, (i) => buckets[i]!.waitTurn(host, gapMs).then(() => undefined));
    const shared = measure(server.requests());

    // Run 2: each fetcher keeps its own gap and knows nothing of the others.
    server.reset();
    const nextSlot = new Array<number>(fetchers).fill(0);
    await runFetchers(fetchers, total, server.url, async (i) => {
      const wait = nextSlot[i]! - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      nextSlot[i] = Date.now() + gapMs;
    });
    const privateGaps = measure(server.requests());

    const limit = 1000 / gapMs;
    console.log("");
    console.log(`Rate limit: one request every ${gapMs} ms = ${limit} per second, ${fetchers} fetchers, ${total} requests`);
    console.log("");
    console.log("                        shared bucket   private gaps");
    console.log(`  requests per second   ${pad(shared.perSecond.toFixed(2))}${privateGaps.perSecond.toFixed(2)}`);
    console.log(`  most in any 1 s       ${pad(String(shared.maxInAnyWindow))}${privateGaps.maxInAnyWindow}`);
    console.log(`  smallest gap (ms)     ${pad(String(shared.minGapMs))}${privateGaps.minGapMs}`);
    console.log(`  run time (s)          ${pad(shared.seconds.toFixed(1))}${privateGaps.seconds.toFixed(1)}`);
    console.log("");

    // With a 1-token bucket, any 1 s window holds at most floor(1000 / gap) + 1
    // requests (one at each edge). A little slack for arrival jitter on the gap.
    const allowedInWindow = Math.floor(1000 / gapMs) + 1;
    const ok = shared.maxInAnyWindow <= allowedInWindow && shared.minGapMs >= gapMs - 25;
    console.log(ok ? "PASS: the shared bucket kept all fetchers together under the limit." : "FAIL: the shared bucket let requests through too fast.");
    log.info("proof finished", { ok, shared, private: privateGaps });
    process.exitCode = ok ? 0 : 1;
  } finally {
    for (const c of connections) c.disconnect();
    await server.close();
  }
}

/** `fetchers` loops running at once, sharing a counter, until `total` requests have been sent. */
async function runFetchers(fetchers: number, total: number, baseUrl: string, waitTurn: (i: number) => Promise<void>): Promise<void> {
  let sent = 0;
  await Promise.all(
    Array.from({ length: fetchers }, async (_, i) => {
      // Claim a request number before waiting (no await between check and
      // increment), so the fetchers never send more than `total` together.
      while (sent < total) {
        const n = ++sent;
        await waitTurn(i);
        const res = await fetch(`${baseUrl}/page/${n}`);
        await res.text();
      }
    }),
  );
}

function measure(records: RequestRecord[]): RunResult {
  const times = records.filter((r) => r.path.startsWith("/page/")).map((r) => r.at).sort((a, b) => a - b);
  const seconds = (times[times.length - 1]! - times[0]!) / 1000;
  const gaps = times.slice(1).map((t, i) => t - times[i]!);
  let maxInAnyWindow = 0;
  for (let i = 0, j = 0; i < times.length; i++) {
    while (times[i]! - times[j]! >= 1000) j++;
    maxInAnyWindow = Math.max(maxInAnyWindow, i - j + 1);
  }
  return {
    requests: times.length,
    seconds,
    perSecond: seconds > 0 ? (times.length - 1) / seconds : times.length,
    minGapMs: gaps.length > 0 ? Math.min(...gaps) : 0,
    maxInAnyWindow,
  };
}

function pad(s: string): string {
  return s.padEnd(16);
}

main().catch((error: unknown) => {
  log.error("proof stopped with an error", { error });
  process.exitCode = 1;
});
