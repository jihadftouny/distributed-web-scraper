import type { CrawlProgress } from "./types";

/**
 * Small pure functions the pages use to show numbers, times and pages.
 * No React here, so each one is tested on plain values (format.test.ts).
 */

/** Whole percent of `part` in `whole`; 0 when there is no whole yet. */
export function percent(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return Math.round((part / whole) * 100);
}

/** "12 done, 1 failed of 20 admitted (7 pending)": a crawl's progress in one line. */
export function progressText(progress: CrawlProgress): string {
  const { admitted, done, failed, pending } = progress;
  const base = `${done} done, ${failed} failed of ${admitted} admitted`;
  return pending > 0 ? `${base} (${pending} pending)` : base;
}

/** "12 s ago", "3 min ago", "2 h ago", "4 d ago"; "just now" under a second (or a clock slightly ahead). */
export function ago(iso: string, now: number = Date.now()): string {
  const seconds = Math.floor((now - Date.parse(iso)) / 1000);
  if (seconds < 1) return "just now";
  if (seconds < 60) return `${seconds} s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86_400)} d ago`;
}

/** "2 Dec 2026, 19:00" in the browser's time zone. */
export function dateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** How many pages `total` results make, `perPage` at a time (at least 1). */
export function pageCount(total: number, perPage: number): number {
  return Math.max(1, Math.ceil(total / perPage));
}

/**
 * The page numbers to show around the current one (search's page-number
 * paging, ADR-014): at most `width` of them, the current one in the middle
 * when it can be. pageWindow(7, 20) → [5, 6, 7, 8, 9].
 */
export function pageWindow(current: number, pages: number, width = 5): number[] {
  const size = Math.min(width, pages);
  const first = Math.min(Math.max(1, current - Math.floor(size / 2)), pages - size + 1);
  return Array.from({ length: size }, (_, i) => first + i);
}

/**
 * The HTML heading for a block's level, one below the page's: the page's own
 * <h1> is the document title, so a level-1 heading inside it is an <h2>.
 */
export function headingTag(level: number | null): "h2" | "h3" | "h4" | "h5" | "h6" {
  const shifted = Math.min(Math.max((level ?? 2) + 1, 2), 6);
  return `h${shifted}` as "h2" | "h3" | "h4" | "h5" | "h6";
}

/** A list block's items: one per line (ADR-009), blank lines dropped. */
export function listItems(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** The first 12 characters of a SHA-256: enough to tell versions apart on screen. */
export function shortHash(hash: string | null): string {
  return hash ? hash.slice(0, 12) : "none";
}
