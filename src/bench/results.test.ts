import { describe, expect, it } from "vitest";

import { niceMax, niceTicks, renderChart } from "./chart.js";
import { formatSplit, fromCsv, limitPagesPerMinute, pagesPerMinute, siteLoad, summarize, toCsv, type BenchRun } from "./results.js";

function run(overrides: Partial<BenchRun>): BenchRun {
  return {
    run: 1,
    kind: "configured",
    repeat: 1,
    workers: 1,
    concurrency: 4,
    intervalMs: 200,
    latencyMs: 900,
    crawlId: "cabc123",
    startedAt: "2026-12-03T10:00:00.000Z",
    admitted: 601,
    done: 601,
    failed: 0,
    seconds: 150,
    pagesPerMinute: 240.4,
    siteRequests: 601,
    status200: 0,
    status304: 601,
    siteRequestsPerSecond: 4.01,
    minGapMs: 200,
    maxInAnySecond: 5,
    retries: 0,
    meanSlotMs: 990,
    jobsPerWorker: "601",
    ...overrides,
  };
}

describe("siteLoad: what the test site received, from its request log", () => {
  it("counts page requests only (robots.txt is not a page), with their statuses, rate, smallest gap and busiest second", () => {
    const records = [
      { path: "/robots.txt", at: 0, status: 200 },
      { path: "/", at: 1000, status: 304 },
      { path: "/page/1", at: 1200, status: 304 },
      { path: "/page/2", at: 1400, status: 200 },
      { path: "/page/3", at: 1650, status: 304 },
      { path: "/page/4", at: 3000, status: 304 },
    ];
    expect(siteLoad(records)).toEqual({ requests: 5, status200: 1, status304: 4, seconds: 2, perSecond: 2, minGapMs: 200, maxInAnySecond: 4 });
  });

  it("an empty log is zeros, not NaN", () => {
    expect(siteLoad([])).toEqual({ requests: 0, status200: 0, status304: 0, seconds: 0, perSecond: 0, minGapMs: 0, maxInAnySecond: 0 });
  });
});

describe("the arithmetic", () => {
  it("pages per minute counts done and failed pages, like the crawl CLI", () => {
    expect(pagesPerMinute(590, 10, 120)).toBe(300);
  });

  it("a 200 ms gap is a ceiling of 300 pages a minute (one request per page)", () => {
    expect(limitPagesPerMinute(200)).toBe(300);
  });

  it("the job split lists each worker's count, busiest first", () => {
    expect(formatSplit(new Map([["a", 140], ["b", 160], ["c", 150]]))).toBe("160 150 140");
  });
});

describe("the CSV", () => {
  it("reads back what it wrote", () => {
    const runs = [run({}), run({ run: 2, kind: "loose", intervalMs: 20, workers: 4, seconds: 40.123, pagesPerMinute: 898.7, jobsPerWorker: "151 150 150 150" })];
    const back = fromCsv(toCsv(runs));
    expect(back[0]).toEqual(runs[0]);
    expect(back[1]).toEqual({ ...runs[1], seconds: 40.12, pagesPerMinute: 898.7 });
  });

  it("refuses a field that would break the format", () => {
    expect(() => toCsv([run({ jobsPerWorker: "1,2" })])).toThrow(/comma/);
  });
});

describe("summarize: the mean per condition and worker count, and the speedup against 1 worker", () => {
  it("leaves the warm-up out and compares each condition with its own 1-worker mean", () => {
    const runs = [
      run({ kind: "warmup", workers: 4, pagesPerMinute: 1000, seconds: 1 }),
      run({ workers: 1, pagesPerMinute: 200, seconds: 180 }),
      run({ workers: 1, pagesPerMinute: 240, seconds: 150 }),
      run({ workers: 4, pagesPerMinute: 297, seconds: 121 }),
      run({ kind: "loose", intervalMs: 20, workers: 1, pagesPerMinute: 240, seconds: 150 }),
      run({ kind: "loose", intervalMs: 20, workers: 4, pagesPerMinute: 900, seconds: 40 }),
    ];
    const rows = summarize(runs);
    expect(rows.map((r) => [r.kind, r.workers, r.runs, r.meanPagesPerMinute, Number(r.speedup.toFixed(2))])).toEqual([
      ["configured", 1, 2, 220, 1],
      ["configured", 4, 1, 297, 1.35],
      ["loose", 1, 1, 240, 1],
      ["loose", 4, 1, 900, 3.75],
    ]);
  });
});

describe("the chart", () => {
  it("round axis tops and ticks", () => {
    expect(niceMax(324)).toBe(500);
    expect(niceMax(180)).toBe(200);
    expect(niceTicks(500)).toEqual([0, 100, 200, 300, 400, 500]);
    expect(niceTicks(250)).toEqual([0, 50, 100, 150, 200, 250]);
  });

  it("draws one dot per measured run, the ceiling line, the report's palette, and no warm-up", () => {
    const runs = [run({ kind: "warmup", workers: 4 }), run({ workers: 1 }), run({ workers: 2 }), run({ workers: 4 }), run({ kind: "loose", intervalMs: 20, workers: 4 })];
    const svg = renderChart(runs, { title: "T & <x>", subtitle: "S" });
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("T &amp; &lt;x&gt;");
    // 4 measured runs x 2 panels, each dot with its hover title
    expect(svg.match(/<g><(circle|rect)/g)).toHaveLength(8);
    expect(svg).toContain("ceiling of the configured limit: 300 pages/min");
    // the report's palette, light only: the configured series in teal, the looser one in navy
    expect(svg).toContain(".s1{stroke:#0E7C7B}");
    expect(svg).toContain(".s2{stroke:#102A43}");
    expect(svg).not.toContain("prefers-color-scheme");
  });
});
