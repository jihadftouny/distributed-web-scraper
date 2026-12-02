import { createHash } from "node:crypto";

import { blocksOf, cleanDom, cleanText, textOf, type Block } from "./clean.js";
import { normalizeUrl } from "./normalize.js";
import { linksIn, pageBase } from "./parse.js";
import type { PageLink, ParsedPage, SiteConfig } from "./types.js";

/**
 * Documents: what the crawler stores and versions (ADR-008, ADR-010).
 *
 * One page is one document for AUB and Yale, identified by its URL. For
 * Stanford, one course is one document, identified by its course code: a
 * course has no link of its own, and moves between results pages when
 * courses are added.
 *
 * Pure functions: no network, no database, no logging; tested on saved pages.
 */

export interface DocumentLink {
  /** Normalized like the crawl's own URLs on the site's hosts, so "which pages link here" matches the pages' URLs. */
  targetUrl: string;
  text: string;
}

/** A cleaned document, before validation. The database adds its id and version number. */
export interface CleanDocument {
  site: string;
  /** Who the document is: its URL, or (Stanford) its course code. */
  documentKey: string;
  /** The page it was read from. */
  url: string;
  title: string;
  blocks: Block[];
  /** Every link in it, in scope or not (ADR-009). */
  links: DocumentLink[];
  /** Site-specific field: Stanford's course code; null for page documents. */
  courseCode: string | null;
  /** SHA-256 of the cleaned content: the title and the blocks (ADR-008). */
  contentHash: string;
  crawledAt: Date;
}

export interface PageForDocuments {
  html: string;
  /** The URL the page is stored under (normalized, before redirects): a page document's identity. */
  url: string;
  /** Where redirects ended: relative links resolve against it. */
  finalUrl: string;
  crawledAt: Date;
  /** parsePage() of the same HTML: the page's title and every link on it. */
  parsed: Pick<ParsedPage, "title" | "links">;
}

/** The documents one fetched page holds: one, or (Stanford) one per course; none on a page with no courses. */
export function buildDocuments(page: PageForDocuments, site: SiteConfig): CleanDocument[] {
  const { $, root } = cleanDom(page.html, site);
  const element = root.get(0);

  if (!site.courses) {
    return [
      makeDocument(site, page, {
        documentKey: page.url,
        title: page.parsed.title,
        blocks: element ? blocksOf($, element) : [],
        links: page.parsed.links,
        courseCode: null,
      }),
    ];
  }

  const courses = site.courses;
  const base = pageBase($, page.finalUrl);
  return root
    .find(courses.item)
    .toArray()
    .map((item) => {
      const courseCode = cleanText(textOf($(item).find(courses.courseCode).get(0))).replace(/:$/, "").trim();
      return makeDocument(site, page, {
        documentKey: courseCode,
        title: cleanText(textOf($(item).find(courses.title).get(0))),
        blocks: blocksOf($, item),
        links: linksIn($, $(item), base).links,
        courseCode,
      });
    });
}

function makeDocument(
  site: SiteConfig,
  page: PageForDocuments,
  parts: { documentKey: string; title: string; blocks: Block[]; links: PageLink[]; courseCode: string | null },
): CleanDocument {
  return {
    site: site.id,
    documentKey: parts.documentKey,
    url: page.url,
    title: parts.title,
    blocks: parts.blocks,
    links: parts.links.map((link) => ({ targetUrl: linkTarget(link.href, site), text: cleanText(link.text) })),
    courseCode: parts.courseCode,
    contentHash: contentHash(parts.title, parts.blocks),
    crawledAt: page.crawledAt,
  };
}

/**
 * The hash that decides "changed or not" (ADR-008): SHA-256 over the title
 * and the blocks, never the raw HTML. AUB's raw HTML carries the time it was
 * served inside a script, so it differs on every visit; the cleaned content
 * doesn't. The links are not part of it (ADR-008: title and blocks).
 */
export function contentHash(title: string, blocks: Block[]): string {
  const canonical = JSON.stringify([
    title,
    blocks.map((block) => [
      block.type,
      block.type === "heading" ? block.level : null,
      block.text,
      block.type === "table" ? block.header : null,
      block.type === "table" ? block.rows : null,
    ]),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * The body text full-text search reads (ADR-012): every block's text, in page
 * order, one block per line. A table block's text already holds its rows. The
 * title is indexed separately, with a higher weight. Migration 006 builds the
 * same text from the stored blocks for the versions saved before it.
 */
export function searchBody(blocks: Block[]): string {
  return blocks.map((block) => block.text).join("\n");
}

/**
 * A link's stored target. On the site's own hosts it gets the same
 * normalization as the crawl's URLs (lowercased paths on AUB, https on Yale),
 * so it matches the URL a page is stored under; elsewhere only the generic
 * rules apply. Never null: a link we can't normalize is kept as found.
 */
function linkTarget(href: string, site: SiteConfig): string {
  let host: string;
  try {
    host = new URL(href).hostname;
  } catch {
    return href;
  }
  const ownSite = site.allowedHosts.includes(host);
  return normalizeUrl(href, undefined, ownSite ? { lowercasePath: site.lowercasePath, forceHttps: site.forceHttps } : {}) ?? href;
}
