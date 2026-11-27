import type { SiteConfig } from "./types.js";

/**
 * Scope: is this URL part of the site we are crawling? This is the brief's
 * "limit each crawl by domain", plus staying inside the catalog part of the
 * site and skipping files that aren't web pages.
 *
 * Pure function: it returns a decision with a reason; the caller logs it.
 * Expects a URL that has already been through normalizeUrl().
 */

export type ScopeDecision = { inScope: true } | { inScope: false; reason: ScopeRejection };

export type ScopeRejection =
  | "other-host"
  | "query-string"
  | "outside-allowed-paths"
  | "denied-path"
  | "not-a-web-page";

/** File types we don't fetch in M1. (PDFs may come back in M5 as the extra content type.) */
const NON_PAGE_EXTENSIONS = [
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".zip",
  ".jpg", ".jpeg", ".png", ".gif", ".svg", ".webp", ".ico",
  ".mp3", ".mp4", ".mov", ".css", ".js", ".json", ".xml", ".ics", ".txt",
];

export function checkScope(url: string, site: SiteConfig): ScopeDecision {
  const parsed = new URL(url);
  if (!site.allowedHosts.includes(parsed.hostname)) return reject("other-host");
  if (site.skipQueryUrls && parsed.search !== "") return reject("query-string");

  // Compared without case: AUB's prefixes and paths are lowercase anyway, and
  // for the other sites a looser match only keeps more of the same catalog.
  const path = parsed.pathname.toLowerCase();
  if (!site.allowedPathPrefixes.some((prefix) => path.startsWith(prefix.toLowerCase()))) {
    return reject("outside-allowed-paths");
  }
  if (site.deniedPathPrefixes.some((prefix) => path.startsWith(prefix.toLowerCase()))) {
    return reject("denied-path");
  }
  if (NON_PAGE_EXTENSIONS.some((extension) => path.endsWith(extension))) {
    return reject("not-a-web-page");
  }
  return { inScope: true };
}

function reject(reason: ScopeRejection): ScopeDecision {
  return { inScope: false, reason };
}
