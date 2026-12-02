import * as cheerio from "cheerio";
import type { AnyNode, Element } from "domhandler";

import type { SiteConfig } from "./types.js";

/**
 * Cleaning: raw HTML in, the page's content out as ordered blocks (title,
 * headings, paragraphs, lists, tables), with scripts, styles, navigation,
 * footers and ads removed (brief, Task 4; ADR-009).
 *
 * Pure functions: no network, no database, no logging. Unit-tested on saved
 * real pages (test/fixtures). Uses Cheerio, an HTML parser (the brief bans
 * regex for HTML).
 */

export type Block =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  /** One item per line. Nested lists are flattened into the same lines, in order. */
  | { type: "list"; text: string }
  /**
   * A data table (the extra content type, ADR-009): its header row (empty when
   * it has none) and its body rows, every row padded to the same width so it
   * stores as rows and columns. `text` is the same table as plain lines
   * (cells joined by " | "), so every block has readable, searchable text.
   */
  | { type: "table"; text: string; header: string[]; rows: string[][] };

/**
 * Page furniture removed from every page before anything is read: code,
 * navigation, site headers and footers, side boxes, form controls, embeds and
 * ads. A <header> or <footer> inside an <article> belongs to that article and
 * is kept (see removeNoise).
 */
const NOISE_SELECTORS = [
  // code and invisible things
  "script", "style", "noscript", "template", "link", "meta",
  // embeds and drawings: no text of their own
  "iframe", "object", "embed", "svg", "canvas",
  // navigation, site header and footer, side boxes
  "nav", "aside", "[role=navigation]", "[role=banner]", "[role=contentinfo]", "[role=search]", "[role=complementary]",
  // form controls (a <form> itself is kept: SharePoint wraps the whole page in one)
  "input", "select", "textarea", "button",
  // ads
  ".ad", ".ads", ".advert", ".advertisement", "ins.adsbygoogle", "[id^=google_ads]", "[data-ad-slot]",
].join(", ");

/** Where the content is when a site names no selector, first match wins. */
const FALLBACK_ROOTS = ["main", "[role=main]", "body"];

const BLOCK_TAGS = new Set([
  "address", "article", "blockquote", "body", "caption", "center", "dd", "details", "dialog", "div", "dl", "dt",
  "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "html",
  "li", "main", "ol", "p", "pre", "section", "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul",
]);
const BLOCK_SELECTOR = [...BLOCK_TAGS].join(", ");

export interface CleanDom {
  $: cheerio.CheerioAPI;
  /** The content root: empty when the site's content selector matched nothing. */
  root: cheerio.Cheerio<AnyNode>;
}

/**
 * Loads the page, removes the furniture (everywhere, then the site's own
 * `remove` list) and picks the content root. Returns the parsed document so
 * the caller can read blocks from the root, or from parts of it (one
 * Stanford course per element).
 */
export function cleanDom(html: string, site: Pick<SiteConfig, "selectors">): CleanDom {
  const $ = cheerio.load(html);
  removeNoise($);
  for (const selector of site.selectors.remove ?? []) $(selector).remove();
  return { $, root: contentRoot($, site.selectors.content) };
}

function removeNoise($: cheerio.CheerioAPI): void {
  $(NOISE_SELECTORS).remove();
  // A site's header and footer go; an article's own header and footer stay.
  $("header, footer")
    .filter((_, element) => $(element).closest("article").length === 0)
    .remove();
}

function contentRoot($: cheerio.CheerioAPI, selector: string | undefined): cheerio.Cheerio<AnyNode> {
  if (selector !== undefined) return $(selector).first();
  for (const fallback of FALLBACK_ROOTS) {
    const root = $(fallback).first();
    if (root.length > 0) return root;
  }
  return $("body").first();
}

/** The cleaned page in one call: the content root's blocks, in page order. */
export function cleanHtml(html: string, site: Pick<SiteConfig, "selectors">): Block[] {
  const { $, root } = cleanDom(html, site);
  const element = root.get(0);
  return element ? blocksOf($, element) : [];
}

/**
 * Walks an element in document order and returns its blocks.
 *
 * - h1 to h6: a heading with its level. p and pre: a paragraph.
 * - ul, ol, dl: a list, one item per line.
 * - table: a table block if it is a data table (isDataTable), otherwise its
 *   cells are read like any other container (a layout table only arranges things).
 * - Text that sits directly in a container (a <div> with text and links, as
 *   SharePoint and Stanford write it) is gathered into a paragraph, closed at
 *   the next block-level element.
 * Blocks with no text are dropped.
 */
export function blocksOf($: cheerio.CheerioAPI, element: AnyNode): Block[] {
  const blocks: Block[] = [];
  let pending: string[] = [];

  const flush = (): void => {
    const text = cleanText(pending.join(""));
    pending = [];
    if (text !== "") blocks.push({ type: "paragraph", text });
  };

  const walk = (node: AnyNode): void => {
    if (node.type === "text") {
      pending.push(node.data);
      return;
    }
    if (node.type !== "tag") return; // comments, processing instructions
    const tag = node.tagName.toLowerCase();

    const heading = /^h([1-6])$/.exec(tag);
    if (heading) {
      flush();
      push(blocks, { type: "heading", level: Number(heading[1]), text: cleanText(textOf(node)) });
      return;
    }
    if (tag === "p" || tag === "pre") {
      flush();
      push(blocks, { type: "paragraph", text: cleanText(textOf(node)) });
      return;
    }
    if (tag === "ul" || tag === "ol" || tag === "dl") {
      flush();
      push(blocks, { type: "list", text: listItems($, node).join("\n") });
      return;
    }
    if (tag === "table" && isDataTable($, node)) {
      flush();
      push(blocks, tableBlock($, node));
      return;
    }
    if (tag === "br") {
      pending.push(" ");
      return;
    }
    if (BLOCK_TAGS.has(tag) || $(node).find(BLOCK_SELECTOR).length > 0) {
      // A container (or an inline element wrapping block-level ones): its own
      // text is a paragraph of its own, closed before and after it.
      flush();
      for (const child of node.children) walk(child);
      flush();
      return;
    }
    // An inline element (a, span, strong...): its text joins the paragraph.
    pending.push(textOf(node));
  };

  for (const child of childrenOf(element)) walk(child);
  flush();
  return blocks;
}

function childrenOf(node: AnyNode): AnyNode[] {
  return "children" in node ? node.children : [];
}

function push(blocks: Block[], block: Block): void {
  if (block.text !== "") blocks.push(block);
}

/**
 * The layout-vs-data rule (to confirm with Jihad): a table is a data table
 * when it is a grid of at least 2 rows and 2 columns, holds no other table,
 * and isn't marked role="presentation" or "none". Anything else only arranges
 * the page (a one-column list of boxes, one row of links, a table wrapping
 * tables), so its cells are read as ordinary content instead.
 * <th> isn't required: many real data tables (SharePoint's among them) use
 * only <td>.
 */
export function isDataTable($: cheerio.CheerioAPI, table: AnyNode): boolean {
  const role = ($(table).attr("role") ?? "").toLowerCase();
  if (role === "presentation" || role === "none") return false;
  if ($(table).find("table").length > 0) return false;
  const rows = $(table).find("tr");
  if (rows.length < 2) return false;
  return rows.toArray().some((row) => $(row).children("td, th").length >= 2);
}

/**
 * A data table as a block. The header row, first rule that matches: the last
 * row of <thead>; else the first row when it is all <th>; else the first row
 * when it is all <td> and every cell with text in it is wholly bold (<strong>,
 * <b>, or a font-weight of bold or 600+), which is how AUB's SharePoint writes
 * its header rows; none otherwise. Rows with no text of their own are dropped
 * (spacers). A cell spanning several rows is repeated into each row it covers
 * (cellGrid). Cells spanning several columns count once (to confirm).
 */
function tableBlock($: cheerio.CheerioAPI, table: Element): Block {
  const rows = $(table).find("tr").toArray();
  const grid = cellGrid($, rows);

  const theadRows = $(table).find("thead tr").toArray();
  let headerRow: Element | undefined = theadRows.at(-1);
  if (!headerRow && rows[0] && $(rows[0]).children("td").length === 0 && $(rows[0]).children("th").length > 0) {
    headerRow = rows[0];
  }
  if (!headerRow && rows[0] && isBoldRow($, rows[0])) headerRow = rows[0];

  const header = grid.find((line) => headerRow !== undefined && line.row === headerRow)?.cells ?? [];
  const body = grid
    .filter((line) => line.row !== headerRow && !theadRows.includes(line.row) && line.ownText)
    .map((line) => line.cells);

  const caption = cleanText(textOf($(table).children("caption").get(0)));
  const lines = [caption, ...[header, ...body].filter((cells) => cells.length > 0).map((cells) => cells.join(" | "))];
  const width = Math.max(header.length, ...body.map((cells) => cells.length));
  const pad = (cells: string[]): string[] => [...cells, ...Array<string>(width - cells.length).fill("")];
  return {
    type: "table",
    text: lines.filter((line) => line !== "").join("\n"),
    header: header.length > 0 ? pad(header) : [],
    rows: body.map(pad),
  };
}

/**
 * Every row's cells at their true column positions. A cell spanning several
 * rows (rowspan) is repeated into each row it covers, so the cells after it
 * keep their columns instead of shifting left (ccc.aspx: a faculty cell
 * spanning its majors). A span ends with its row group (<thead>, <tbody>,
 * <tfoot>), as in HTML. A cell spanning several columns still takes one
 * position (to confirm). `ownText`: the row's own cells have text, so a
 * spacer row under a span is still a spacer.
 */
function cellGrid($: cheerio.CheerioAPI, rows: Element[]): { row: Element; cells: string[]; ownText: boolean }[] {
  /** Per column position: the text of a cell spanning down, and how many more rows it covers. */
  let spans: ({ text: string; rows: number } | undefined)[] = [];
  let group: Element["parent"] = null;
  return rows.map((row) => {
    if (row.parent !== group) {
      spans = [];
      group = row.parent;
    }
    const cells: string[] = [];
    /** Fills the positions held by spans from above, from the current one on; `upTo` also fills gaps with "". */
    const fillSpans = (upTo = -1): void => {
      for (;;) {
        const span = spans[cells.length];
        if (span !== undefined && span.rows > 0) {
          cells.push(span.text);
          span.rows -= 1;
        } else if (cells.length <= upTo) {
          cells.push("");
        } else {
          return;
        }
      }
    };
    let ownText = false;
    for (const cell of $(row).children("td, th").toArray()) {
      fillSpans();
      const text = cleanText(textOf(cell));
      if (text !== "") ownText = true;
      const rowspan = Number.parseInt($(cell).attr("rowspan") ?? "", 10);
      spans[cells.length] = rowspan > 1 ? { text, rows: rowspan - 1 } : undefined;
      cells.push(text);
    }
    // Spans to the right of the row's last cell.
    fillSpans(spans.findLastIndex((span) => span !== undefined && span.rows > 0));
    return { row, cells, ownText };
  });
}

/**
 * A header row written as bold <td> cells (AUB's SharePoint has no <th>): the
 * row has no <th>, at least one cell with text, and every cell with text is
 * wholly bold. A row with one bold label and plain values beside it is not.
 */
function isBoldRow($: cheerio.CheerioAPI, row: Element): boolean {
  if ($(row).children("th").length > 0) return false;
  const filled = $(row)
    .children("td")
    .toArray()
    .filter((cell) => cleanText(textOf(cell)) !== "");
  return filled.length > 0 && filled.every((cell) => isWhollyBold(cell, false));
}

/**
 * True when every piece of visible text under the node is bold. The nearest
 * element that sets a weight decides (fontWeight), so <strong> inside a
 * font-weight:normal span is bold, and a font-weight:normal span inside
 * <strong> is not.
 */
function isWhollyBold(node: AnyNode, bold: boolean): boolean {
  if (node.type === "text") return bold || cleanText(node.data) === "";
  if (node.type !== "tag") return true; // comments
  const here = fontWeight(node) ?? bold;
  return node.children.every((child) => isWhollyBold(child, here));
}

/** An element's own weight: bold for <b>, <strong> or a bold style, not bold for a lighter style, undefined when it sets none. */
function fontWeight(element: Element): boolean | undefined {
  // The style attribute is a CSS declaration list, not HTML: a regex reads it.
  const weight = /font-weight\s*:\s*([a-z0-9]+)/i.exec(element.attribs.style ?? "")?.[1]?.toLowerCase();
  if (weight !== undefined) return weight === "bold" || weight === "bolder" || Number(weight) >= 600;
  const tag = element.tagName.toLowerCase();
  return tag === "b" || tag === "strong" ? true : undefined;
}

/**
 * A list's items, one string each, in document order. A nested list's items
 * follow their parent item as items of their own; an item's text never
 * includes its nested list (it would be read twice).
 */
function listItems($: cheerio.CheerioAPI, list: Element): string[] {
  const itemTag = list.tagName.toLowerCase() === "dl" ? "dt, dd" : "li";
  return $(list)
    .find(itemTag)
    .toArray()
    .map((item) => cleanText(textOf(item, new Set(["ul", "ol", "dl"]))))
    .filter((text) => text !== "");
}

/**
 * The text a reader sees in a node: text nodes joined as they stand, with a
 * space where a block-level element or a <br> breaks the line (Cheerio's
 * .text() would glue "line one<br>line two" into "line oneline two").
 * Elements named in `skip` are left out with everything inside them.
 */
export function textOf(node: AnyNode | undefined, skip: ReadonlySet<string> = new Set()): string {
  if (!node) return "";
  if (node.type === "text") return node.data;
  if (node.type !== "tag" && node.type !== "root") return "";
  const parts: string[] = [];
  for (const child of node.children) {
    if (child.type === "tag") {
      const tag = child.tagName.toLowerCase();
      if (skip.has(tag)) continue;
      if (tag === "br") {
        parts.push(" ");
        continue;
      }
      const block = BLOCK_TAGS.has(tag);
      if (block) parts.push(" ");
      parts.push(textOf(child, skip));
      if (block) parts.push(" ");
    } else {
      parts.push(textOf(child, skip));
    }
  }
  return parts.join("");
}

/**
 * Normalizes text for storing and hashing: no-break spaces become spaces,
 * zero-width characters (AUB's SharePoint scatters them through headings) are
 * removed, runs of whitespace become one space, and the ends are trimmed.
 */
export function cleanText(text: string): string {
  return text
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
