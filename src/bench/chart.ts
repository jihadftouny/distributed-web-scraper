import { limitPagesPerMinute, summarize, type BenchRun, type RunKind, type Summary } from "./results.js";

/**
 * The benchmark chart, as a standalone SVG (no library, nothing downloaded):
 * two panels side by side, pages per minute and wall time against the number
 * of workers, one line per rate-limit condition through the mean of its runs,
 * every single run as a dot. The configured limit's ceiling is a dashed line.
 * Light and dark colours both live in the file (prefers-color-scheme); each
 * dot has a <title>, shown on hover when the SVG is opened on its own.
 */

const WIDTH = 960;
const HEIGHT = 490;
const TOP = 160;
const BOTTOM = 420;
const PANEL_WIDTH = 380;
const PANEL_LEFTS = [74, 548] as const;

type Measured = Exclude<RunKind, "warmup">;

/** Categorical slots 1 and 2 (blue, orange), and a second channel: the marker's shape. */
const SERIES: Record<Measured, { line: string; fill: string; shape: "circle" | "square" }> = {
  configured: { line: "s1", fill: "f1", shape: "circle" },
  loose: { line: "s2", fill: "f2", shape: "square" },
};

export interface ChartText {
  title: string;
  subtitle: string;
}

interface Panel {
  title: string;
  run: (r: BenchRun) => number;
  mean: (s: Summary) => number;
  unit: string;
  withCap: boolean;
}

export function renderChart(allRuns: readonly BenchRun[], text: ChartText): string {
  const runs = allRuns.filter((r) => r.kind !== "warmup");
  const summary = summarize(runs);
  const kinds = (["configured", "loose"] as const).filter((k) => runs.some((r) => r.kind === k));
  const workerCounts = [...new Set(runs.map((r) => r.workers))].sort((a, b) => a - b);
  const maxWorkers = Math.max(...workerCounts, 2);
  const configuredGap = runs.find((r) => r.kind === "configured")?.intervalMs;
  const cap = configuredGap ? limitPagesPerMinute(configuredGap) : undefined;

  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}" role="img" aria-labelledby="t d" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif">`);
  out.push(`<title id="t">${esc(text.title)}</title>`);
  out.push(`<desc id="d">${esc(describe(summary))}</desc>`);
  out.push(`<style>
  .bg{fill:#ffffff} .ink{fill:#191919} .ink2{fill:#666666} .grid{stroke:#e7e7e7} .axis{stroke:#c2c2c2} .cap{stroke:#666666}
  .s1{stroke:#257de0} .f1{fill:#257de0} .s2{stroke:#f47230} .f2{fill:#f47230} .ring{stroke:#ffffff}
  .num{font-variant-numeric:tabular-nums}
  @media (prefers-color-scheme: dark){
    .bg{fill:#191919} .ink{fill:#efefef} .ink2{fill:#9c9c9c} .grid{stroke:#303030} .axis{stroke:#474747} .cap{stroke:#9c9c9c}
    .s1{stroke:#338ced} .f1{fill:#338ced} .s2{stroke:#e76624} .f2{fill:#e76624} .ring{stroke:#191919}
  }
</style>`);
  out.push(`<rect class="bg" x="0" y="0" width="${WIDTH}" height="${HEIGHT}" rx="8"/>`);
  out.push(`<text class="ink" x="24" y="34" font-size="18" font-weight="600">${esc(text.title)}</text>`);
  out.push(`<text class="ink2" x="24" y="56" font-size="13">${esc(text.subtitle)}</text>`);

  // Legend, one series per line: a line key with the series' marker; the words in ink, never in the series colour.
  kinds.forEach((kind, i) => {
    const gap = runs.find((r) => r.kind === kind)!.intervalMs;
    const label =
      kind === "configured"
        ? `Rate limit as configured: 1 request every ${gap} ms (ceiling ${Math.round(limitPagesPerMinute(gap))} pages/min)`
        : `Looser limit, test site only: 1 request every ${gap} ms (ceiling ${Math.round(limitPagesPerMinute(gap)).toLocaleString("en-US")} pages/min)`;
    const ly = 84 + i * 22;
    out.push(`<line class="${SERIES[kind].line}" x1="24" y1="${ly}" x2="52" y2="${ly}" stroke-width="2" stroke-linecap="round"/>`);
    out.push(marker(kind, 38, ly));
    out.push(`<text class="ink2" x="62" y="${ly + 4}" font-size="13">${esc(label)}</text>`);
  });

  const panels: Panel[] = [
    { title: "Pages per minute (higher is faster)", run: (r) => r.pagesPerMinute, mean: (s) => s.meanPagesPerMinute, unit: "/min", withCap: true },
    { title: "Wall time in seconds (lower is faster)", run: (r) => r.seconds, mean: (s) => s.meanSeconds, unit: " s", withCap: false },
  ];

  panels.forEach((panel, p) => {
    const left = PANEL_LEFTS[p]!;
    const right = left + PANEL_WIDTH;
    const yMax = niceMax(Math.max(...runs.map(panel.run), panel.withCap && cap ? cap : 0) * 1.08);
    const x = (w: number) => left + 28 + ((w - 1) / (maxWorkers - 1)) * (PANEL_WIDTH - 56);
    const y = (v: number) => BOTTOM - (v / yMax) * (BOTTOM - TOP);

    out.push(`<text class="ink" x="${left}" y="${TOP - 18}" font-size="14" font-weight="600">${esc(panel.title)}</text>`);
    for (const t of niceTicks(yMax)) {
      out.push(`<line class="grid" x1="${left}" y1="${f(y(t))}" x2="${right}" y2="${f(y(t))}" stroke-width="1"/>`);
      out.push(`<text class="ink2 num" x="${left - 8}" y="${f(y(t) + 4)}" font-size="12" text-anchor="end">${t.toLocaleString("en-US")}</text>`);
    }
    out.push(`<line class="axis" x1="${left}" y1="${BOTTOM}" x2="${right}" y2="${BOTTOM}" stroke-width="1"/>`);
    for (const w of workerCounts) {
      out.push(`<text class="ink2 num" x="${f(x(w))}" y="${BOTTOM + 20}" font-size="12" text-anchor="middle">${w}</text>`);
    }
    out.push(`<text class="ink2" x="${(left + right) / 2}" y="${BOTTOM + 42}" font-size="12" text-anchor="middle">workers (each runs ${runs[0]?.concurrency ?? "?"} jobs at once)</text>`);

    if (panel.withCap && cap) {
      out.push(`<line class="cap" x1="${left}" y1="${f(y(cap))}" x2="${right}" y2="${f(y(cap))}" stroke-width="1" stroke-dasharray="5 4"/>`);
      out.push(`<text class="ink2" x="${left + 6}" y="${f(y(cap) - 6)}" font-size="12">ceiling of the configured limit: ${Math.round(cap)} pages/min</text>`);
    }

    for (const kind of kinds) {
      const rows = summary.filter((s) => s.kind === kind);
      const points = rows.map((s) => `${f(x(s.workers))},${f(y(panel.mean(s)))}`).join(" ");
      out.push(`<polyline class="${SERIES[kind].line}" points="${points}" fill="none" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
      for (const run of runs.filter((r) => r.kind === kind)) {
        const tip = `${run.workers} worker(s), ${kind === "configured" ? "configured" : "looser"} limit (${run.intervalMs} ms), pass ${run.repeat}: ${run.seconds.toFixed(1)} s, ${Math.round(run.pagesPerMinute)} pages/min`;
        out.push(`<g>${marker(kind, x(run.workers), y(panel.run(run)))}<title>${esc(tip)}</title></g>`);
      }
      // One direct label per line, at its last point: the value the story is about.
      const last = rows[rows.length - 1];
      if (last) {
        const v = panel.mean(last);
        // The slower series sits low on the left panel and high on the right one: label it on its open side.
        const below = (kind === "configured") === panel.withCap;
        out.push(`<text class="ink num" x="${f(x(last.workers) - 12)}" y="${f(y(v) + (below ? 20 : -12))}" font-size="12" font-weight="600" text-anchor="end">${formatValue(v)}${panel.unit}</text>`);
      }
    }
  });

  out.push(`</svg>`);
  return `${out.join("\n")}\n`;
}

/** A filled marker with a 2 px ring in the surface colour, so it stays legible where it crosses a line. */
function marker(kind: Measured, cx: number, cy: number): string {
  const { fill, shape } = SERIES[kind];
  if (shape === "circle") return `<circle class="${fill} ring" cx="${f(cx)}" cy="${f(cy)}" r="5" stroke-width="2"/>`;
  return `<rect class="${fill} ring" x="${f(cx - 5)}" y="${f(cy - 5)}" width="10" height="10" rx="2" stroke-width="2"/>`;
}

function describe(summary: readonly Summary[]): string {
  return summary
    .map((s) => `${s.kind} limit (${s.intervalMs} ms), ${s.workers} worker(s): ${s.meanSeconds.toFixed(1)} s, ${Math.round(s.meanPagesPerMinute)} pages per minute (mean of ${s.runs} run(s))`)
    .join("; ");
}

function formatValue(v: number): string {
  return v >= 100 ? Math.round(v).toLocaleString("en-US") : v.toFixed(1);
}

function f(n: number): string {
  return n.toFixed(1);
}

/** A round top for the axis: 1, 2, 2.5 or 5 times a power of ten, at or above the value. */
export function niceMax(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value - 1e-9) return step * power;
  return 10 * power;
}

/** Round ticks from 0 to max, about five of them. */
export function niceTicks(max: number): number[] {
  const rough = max / 5;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((s) => s * power).find((s) => s >= rough - 1e-9) ?? rough;
  const ticks: number[] = [];
  for (let i = 0; i * step <= max + 1e-9; i++) ticks.push(Math.round(i * step * 1000) / 1000);
  return ticks;
}

function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
