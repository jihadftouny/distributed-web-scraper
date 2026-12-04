/**
 * The scaling benchmark's numbers (brief §3.3): one row per crawl, the
 * request log's arithmetic, and the CSV the rows are kept in. Pure functions,
 * so the CLI (src/cli/bench.ts) does the Docker and Redis work and this file
 * only counts.
 */

/** "configured": the test site's rate limit as the workers run it; "loose": a looser one, for contrast; "warmup": the first crawl, not measured. */
export type RunKind = "warmup" | "configured" | "loose";

export interface BenchRun {
  /** 1, 2, 3... in the order the runs were made. */
  run: number;
  kind: RunKind;
  /** Which pass over the worker counts this run belongs to (0 for the warm-up). */
  repeat: number;
  workers: number;
  /** Jobs one worker runs at once (WORKER_CONCURRENCY). */
  concurrency: number;
  /** The shared per-site gap between two requests (TEST_SITE_INTERVAL_MS). */
  intervalMs: number;
  /** The test server's delay before every page answer (TEST_SERVER_LATENCY_MS). */
  latencyMs: number;
  crawlId: string;
  startedAt: string;
  admitted: number;
  done: number;
  failed: number;
  /** From queueing the start URL to done + failed = admitted, measured on the host. */
  seconds: number;
  pagesPerMinute: number;
  /** Page requests the test site received (robots.txt not counted). */
  siteRequests: number;
  /** Of those, answered 200 / 304 (a re-crawl sends back the ETag; ADR-008). */
  status200: number;
  status304: number;
  /** Page requests per second as the site saw them, first to last arrival. */
  siteRequestsPerSecond: number;
  /** Smallest gap between two page requests, at the site. */
  minGapMs: number;
  /** Most page requests in any 1 s window, at the site. */
  maxInAnySecond: number;
  /** Attempts beyond each job's first, summed over the jobs (0 = every page worked the first time). */
  retries: number;
  /** Average time a job held its worker slot (BullMQ finishedOn - processedOn): waiting for its token, the fetch, the rest. */
  meanSlotMs: number;
  /** Jobs each worker container finished, busiest first, e.g. "152 150 150 149". */
  jobsPerWorker: string;
}

/** The request log's view of a run: what the site itself received. */
export interface SiteLoad {
  requests: number;
  status200: number;
  status304: number;
  seconds: number;
  perSecond: number;
  minGapMs: number;
  maxInAnySecond: number;
}

export interface LoggedRequest {
  path: string;
  at: number;
  status: number | null;
}

/** Page requests only (robots.txt is the crawler reading the rules, not a page), from the test server's /__requests. */
export function siteLoad(records: readonly LoggedRequest[]): SiteLoad {
  const pages = records.filter((r) => r.path !== "/robots.txt");
  const times = pages.map((r) => r.at).sort((a, b) => a - b);
  const gaps = times.slice(1).map((t, i) => t - times[i]!);
  let maxInAnySecond = 0;
  for (let i = 0, j = 0; i < times.length; i++) {
    while (times[i]! - times[j]! >= 1000) j++;
    maxInAnySecond = Math.max(maxInAnySecond, i - j + 1);
  }
  const seconds = times.length > 1 ? (times[times.length - 1]! - times[0]!) / 1000 : 0;
  return {
    requests: times.length,
    status200: pages.filter((r) => r.status === 200).length,
    status304: pages.filter((r) => r.status === 304).length,
    seconds,
    perSecond: seconds > 0 ? (times.length - 1) / seconds : 0,
    minGapMs: gaps.length > 0 ? Math.min(...gaps) : 0,
    maxInAnySecond,
  };
}

/** Pages per minute: done and failed URLs both count as handled (the crawl CLI's own rule). */
export function pagesPerMinute(done: number, failed: number, seconds: number): number {
  return seconds > 0 ? ((done + failed) / seconds) * 60 : 0;
}

/** Jobs per worker, busiest first, as one CSV-safe field. */
export function formatSplit(jobsByWorker: ReadonlyMap<string, number>): string {
  return [...jobsByWorker.values()].sort((a, b) => b - a).join(" ");
}

/** The ceiling the shared bucket puts on one site, in pages a minute (one request per page). */
export function limitPagesPerMinute(intervalMs: number): number {
  return 60_000 / intervalMs;
}

// --- CSV ---------------------------------------------------------------------

const COLUMNS: ReadonlyArray<[header: string, key: keyof BenchRun]> = [
  ["run", "run"],
  ["kind", "kind"],
  ["repeat", "repeat"],
  ["workers", "workers"],
  ["concurrency_per_worker", "concurrency"],
  ["rate_limit_gap_ms", "intervalMs"],
  ["page_delay_ms", "latencyMs"],
  ["crawl_id", "crawlId"],
  ["started_at", "startedAt"],
  ["admitted", "admitted"],
  ["done", "done"],
  ["failed", "failed"],
  ["seconds", "seconds"],
  ["pages_per_minute", "pagesPerMinute"],
  ["site_requests", "siteRequests"],
  ["site_200", "status200"],
  ["site_304", "status304"],
  ["site_requests_per_second", "siteRequestsPerSecond"],
  ["site_min_gap_ms", "minGapMs"],
  ["site_max_in_any_1s", "maxInAnySecond"],
  ["retries", "retries"],
  ["mean_slot_ms", "meanSlotMs"],
  ["jobs_per_worker", "jobsPerWorker"],
];

const NUMERIC = new Set<keyof BenchRun>(COLUMNS.map(([, key]) => key).filter((key) => !["kind", "crawlId", "startedAt", "jobsPerWorker"].includes(key)));

/** One header line, one line per run. No field holds a comma or a quote (checked), so no quoting is needed. */
export function toCsv(runs: readonly BenchRun[]): string {
  const lines = [COLUMNS.map(([header]) => header).join(",")];
  for (const run of runs) {
    lines.push(
      COLUMNS.map(([, key]) => {
        const value = run[key];
        const text = typeof value === "number" ? formatNumber(value) : String(value);
        if (/[",\n]/.test(text)) throw new Error(`CSV field ${key} holds a comma, quote or newline: ${text}`);
        return text;
      }).join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

export function fromCsv(text: string): BenchRun[] {
  const [header, ...lines] = text.trim().split(/\r?\n/);
  const headers = (header ?? "").split(",");
  const expected = COLUMNS.map(([h]) => h);
  if (headers.join(",") !== expected.join(",")) throw new Error(`unexpected CSV header: ${header}`);
  return lines.map((line) => {
    const fields = line.split(",");
    const run: Record<string, string | number> = {};
    COLUMNS.forEach(([, key], i) => {
      const raw = fields[i] ?? "";
      run[key] = NUMERIC.has(key) ? Number(raw) : raw;
    });
    return run as unknown as BenchRun;
  });
}

/** Whole numbers as they are; others to 2 decimals (enough for seconds and rates). */
function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

// --- Summary -----------------------------------------------------------------

export interface Summary {
  kind: RunKind;
  intervalMs: number;
  workers: number;
  runs: number;
  meanSeconds: number;
  meanPagesPerMinute: number;
  /** Pages per minute against the same condition's 1-worker mean. */
  speedup: number;
}

/** The measured runs averaged per condition and worker count, in worker order. */
export function summarize(runs: readonly BenchRun[]): Summary[] {
  const groups = new Map<string, BenchRun[]>();
  for (const run of runs) {
    if (run.kind === "warmup") continue;
    const key = `${run.kind}|${run.workers}`;
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
  const rows = [...groups.values()].map((group) => ({
    kind: group[0]!.kind,
    intervalMs: group[0]!.intervalMs,
    workers: group[0]!.workers,
    runs: group.length,
    meanSeconds: mean(group.map((r) => r.seconds)),
    meanPagesPerMinute: mean(group.map((r) => r.pagesPerMinute)),
    speedup: 0,
  }));
  for (const row of rows) {
    const base = rows.find((r) => r.kind === row.kind && r.workers === Math.min(...rows.filter((x) => x.kind === row.kind).map((x) => x.workers)));
    row.speedup = base && base.meanPagesPerMinute > 0 ? row.meanPagesPerMinute / base.meanPagesPerMinute : 0;
  }
  return rows.sort((a, b) => (a.kind === b.kind ? a.workers - b.workers : a.kind === "configured" ? -1 : 1));
}
