/**
 * URL normalization: rewrite every URL into one standard form, so the seen-set
 * never treats two spellings of the same page as two pages.
 *
 * Pure function: the output depends only on the input. No network, no
 * database, no logging (the caller logs what it decides), so it is unit-tested
 * on plain strings.
 */

export interface NormalizeOptions {
  /** For servers that ignore letter case in paths (AUB's SharePoint). */
  lowercasePath?: boolean;
  /** Rewrite http:// to https:// (for sites that serve everything over https), so the same page isn't crawled under both. */
  forceHttps?: boolean;
}

/** Query parameters that only track where a click came from; they never change the page. */
const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "gclid",
  "fbclid",
]);

/**
 * Returns the normalized URL, or null when the URL can't be crawled
 * (unparsable, or not http/https: mailto:, javascript:, tel: ...).
 *
 * What it does, step by step:
 * 1. Resolve against `base` (relative links like "../b"), which also lowercases
 *    the scheme and host, drops default ports (:443) and resolves "." and ".."
 *    (the WHATWG URL parser does these four).
 * 2. Drop the #fragment: it only tells the browser where to scroll and is never
 *    sent to the server.
 * 3. Drop user:password@ (never keep credentials in a stored URL).
 * 4. Optionally upgrade http:// to https://, and lowercase the path.
 * 5. Remove tracking parameters and sort the rest, so ?b=2&a=1 and ?a=1&b=2
 *    are the same URL. An empty query loses its "?".
 */
export function normalizeUrl(
  input: string,
  base?: string,
  options: NormalizeOptions = {},
): string | null {
  let url: URL;
  try {
    url = new URL(input.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  url.hash = "";
  url.username = "";
  url.password = "";
  if (options.forceHttps && url.protocol === "http:") url.protocol = "https:";
  if (options.lowercasePath) url.pathname = url.pathname.toLowerCase();

  const params = [...url.searchParams.entries()].filter(
    ([key]) => !TRACKING_PARAMS.has(key.toLowerCase()),
  );
  params.sort(([keyA, valueA], [keyB, valueB]) =>
    keyA === keyB ? compare(valueA, valueB) : compare(keyA, keyB),
  );
  url.search = new URLSearchParams(params).toString();

  return url.toString();
}

/** Plain code-point comparison: the same order on every machine (localeCompare is not). */
function compare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
