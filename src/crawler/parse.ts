import * as cheerio from "cheerio";

import type { PageLink, ParsedPage, SiteConfig } from "./types.js";

/**
 * Parsing: HTML in, page title and links out. M5 adds the content blocks.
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

  // A <base href> changes what relative links point to; without one, links
  // are relative to the page's own URL.
  const base = resolveBase($("base[href]").first().attr("href"), pageUrl);

  const title =
    collapseWhitespace($(site.selectors.title).first().text()) ||
    collapseWhitespace($("title").first().text());

  const links: PageLink[] = [];
  let skippedLinks = 0;
  $("a[href]").each((_, element) => {
    const href = ($(element).attr("href") ?? "").trim();
    if (href === "" || href.startsWith("#") || hasNonWebScheme(href)) {
      skippedLinks++;
      return;
    }
    try {
      links.push({ href: new URL(href, base).toString(), text: collapseWhitespace($(element).text()) });
    } catch {
      skippedLinks++;
    }
  });

  return { title, links, skippedLinks, metaRobots: readMetaRobots($) };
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
