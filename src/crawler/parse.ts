import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";

import type { PageLink, ParsedPage, SiteConfig } from "./types.js";

/**
 * Parsing: HTML in, page title and links out. The content blocks are
 * cleaning's job (clean.ts).
 *
 * Pure function: no network, no database, no logging. That is what lets the
 * brief's unit tests run on saved HTML files instead of live sites.
 * Uses Cheerio, an HTML parser (the brief bans regex for HTML).
 */
export function parsePage(
  html: string,
  pageUrl: string,
  site: Pick<SiteConfig, "selectors">,
): ParsedPage {
  const $ = cheerio.load(html);

  const title =
    collapseWhitespace($(site.selectors.title).first().text()) ||
    collapseWhitespace($("title").first().text());

  const { links, skipped } = linksIn($, $.root(), pageBase($, pageUrl));
  return { title, links, skippedLinks: skipped, metaRobots: readMetaRobots($) };
}

/**
 * What relative links on this page are relative to: its <base href> when it
 * sets one, otherwise the page's own URL.
 */
export function pageBase($: cheerio.CheerioAPI, pageUrl: string): string {
  return resolveBase($("base[href]").first().attr("href"), pageUrl);
}

/**
 * Every <a href> inside `scope` (the whole page, or one part of it such as
 * one Stanford course), made absolute against `base`. Empty links, #anchors
 * and non-web schemes (mailto:, javascript:...) are skipped and counted.
 */
export function linksIn($: cheerio.CheerioAPI, scope: cheerio.Cheerio<AnyNode>, base: string): { links: PageLink[]; skipped: number } {
  const links: PageLink[] = [];
  let skipped = 0;
  scope.find("a[href]").each((_, element) => {
    const href = ($(element).attr("href") ?? "").trim();
    if (href === "" || href.startsWith("#") || hasNonWebScheme(href)) {
      skipped++;
      return;
    }
    try {
      links.push({ href: new URL(href, base).toString(), text: collapseWhitespace($(element).text()) });
    } catch {
      skipped++;
    }
  });
  return { links, skipped };
}

function resolveBase(baseHref: string | undefined, pageUrl: string): string {
  if (!baseHref) return pageUrl;
  try {
    return new URL(baseHref, pageUrl).toString();
  } catch {
    return pageUrl;
  }
}

function hasNonWebScheme(href: string): boolean {
  const lower = href.toLowerCase();
  return ["mailto:", "javascript:", "tel:", "data:"].some((scheme) => lower.startsWith(scheme));
}

/** <meta name="robots" content="noindex, nofollow">: the page's own crawling instructions. */
function readMetaRobots($: cheerio.CheerioAPI): ParsedPage["metaRobots"] {
  const directives = $('meta[name="robots" i]')
    .map((_, element) => ($(element).attr("content") ?? "").toLowerCase())
    .get()
    .join(",")
    .split(",")
    .map((directive) => directive.trim());
  const none = directives.includes("none");
  return {
    noindex: none || directives.includes("noindex"),
    nofollow: none || directives.includes("nofollow"),
  };
}

function collapseWhitespace(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(" ");
}
