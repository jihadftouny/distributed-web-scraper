import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { encodeDocumentId } from "../api/documentId.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { instructorNamesIn, nameMatcher, redactInstructorNames, SITES_WITHOUT_INSTRUCTOR_NAMES, type NameMatcher } from "./redact.js";

const log = createLogger("export");

/**
 * The sample data export (the brief's deliverable: at least 100 cleaned
 * documents per site, including one with several versions).
 *
 * - `<site>.jsonl`: one line per document at its latest version (documents
 *   whose latest version is a removal marker are left out and counted),
 *   in document-key order. Blocks and links are read for a batch of
 *   documents in one query each, never one query per document (ADR-009).
 * - `several-versions.json`: one document with every version, oldest first:
 *   the one with the most real content changes (pickMultiVersionDocument).
 * - `README.md`: what is in the folder, the counts, the date, the command.
 *
 * Stanford's documents leave out their instructors' names and any email
 * address (redact.ts): Stanford's terms restrict republishing. The database
 * keeps them.
 *
 * Read-only: the workers are the only writers.
 */

export interface ExportBlock {
  type: "heading" | "paragraph" | "list" | "table";
  /** A heading's level (1 to 6); null otherwise. */
  level: number | null;
  text: string;
  /** A table's header row (empty when it has none); null otherwise. */
  header: string[] | null;
  /** A table's rows of cells; null otherwise. */
  rows: string[][] | null;
}

export interface ExportLink {
  targetUrl: string;
  text: string;
}

/** One cleaned document at one version: the brief's fields plus the site-specific one and its links. */
export interface ExportDocument {
  /** The API's document id (base64url of site + newline + document key): GET /documents/:id. */
  id: string;
  site: string;
  /** Who the document is: the page's URL, or a Stanford course's code (ADR-008, ADR-010). */
  documentKey: string;
  version: number;
  /** The page it was read from (a Stanford course: the results page it was on). */
  url: string;
  title: string;
  /** Stanford's course code; null for page documents. */
  courseCode: string | null;
  /** SHA-256 of the cleaned title and blocks; null on a removal marker. */
  contentHash: string | null;
  removed: boolean;
  /** When this version was crawled. */
  crawledAt: string;
  blocks: ExportBlock[];
  links: ExportLink[];
}

export interface VersionRow {
  id: string;
  site: string;
  document_key: string;
  version: number;
  url: string;
  title: string;
  course_code: string | null;
  content_hash: string | null;
  removed: boolean;
  crawled_at: Date;
}

interface BlockRow {
  version_id: string;
  type: ExportBlock["type"];
  heading_level: number | null;
  text: string;
  table_header: string[] | null;
  table_rows: string[][] | null;
}

interface LinkRow {
  version_id: string;
  target_url: string;
  link_text: string;
}

/** Documents read per batch: their blocks and links come in one query each. */
const BATCH = 200;

/** A version row with its blocks and links, in the export's shape (pure; unit-tested). */
export function toExportDocument(row: VersionRow, blocks: BlockRow[], links: LinkRow[]): ExportDocument {
  return {
    id: encodeDocumentId(row.site, row.document_key),
    site: row.site,
    documentKey: row.document_key,
    version: row.version,
    url: row.url,
    title: row.title,
    courseCode: row.course_code,
    contentHash: row.content_hash,
    removed: row.removed,
    crawledAt: row.crawled_at.toISOString(),
    blocks: blocks.map((b) => ({ type: b.type, level: b.heading_level, text: b.text, header: b.table_header, rows: b.table_rows })),
    links: links.map((l) => ({ targetUrl: l.target_url, text: l.link_text })),
  };
}

/** Each version's blocks and links, for many versions at once (two queries, whatever the count). */
async function withContent(pool: Pool, rows: VersionRow[]): Promise<ExportDocument[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [blocks, links] = await Promise.all([
    pool.query<BlockRow>(
      "SELECT version_id, type, heading_level, text, table_header, table_rows FROM blocks WHERE version_id = ANY($1::bigint[]) ORDER BY version_id, position",
      [ids],
    ),
    pool.query<LinkRow>("SELECT version_id, target_url, link_text FROM links WHERE version_id = ANY($1::bigint[]) ORDER BY version_id, position", [ids]),
  ]);
  const blocksOf = groupBy(blocks.rows, (b) => b.version_id);
  const linksOf = groupBy(links.rows, (l) => l.version_id);
  return rows.map((row) => toExportDocument(row, blocksOf.get(row.id) ?? [], linksOf.get(row.id) ?? []));
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

export interface SiteExport {
  site: string;
  file: string;
  /** Documents written (latest version, not removed). */
  documents: number;
  /** Documents whose latest version is a removal marker: not written. */
  removed: number;
  /** Documents with more than one version. */
  withSeveralVersions: number;
  blocks: number;
  tables: number;
  links: number;
  bytes: number;
  /** Instructors' names left out (redact.ts); only for SITES_WITHOUT_INSTRUCTOR_NAMES. */
  redacted?: RedactionTotals;
}

export interface RedactionTotals {
  /** Instructors the site lists (the names looked for in prose). */
  namesKnown: number;
  /** Documents that lost a block, names, an email or a link. */
  documents: number;
  blocksDropped: number;
  blocksChanged: number;
  linksDropped: number;
  namesReplaced: number;
  emailsRemoved: number;
}

/** A document without its instructors' names and emails, added to the run's totals. */
function withoutInstructorNames(doc: ExportDocument, matcher: NameMatcher | null, totals: RedactionTotals): ExportDocument {
  const r = redactInstructorNames(doc, matcher);
  if (r.blocksDropped + r.blocksChanged + r.linksDropped > 0) totals.documents++;
  totals.blocksDropped += r.blocksDropped;
  totals.blocksChanged += r.blocksChanged;
  totals.linksDropped += r.linksDropped;
  totals.namesReplaced += r.namesReplaced;
  totals.emailsRemoved += r.emailsRemoved;
  return r.document;
}

/** Redacts these documents against every instructor they list; returns them and the totals. */
function redactAll(docs: ExportDocument[]): { docs: ExportDocument[]; totals: RedactionTotals } {
  const names = instructorNamesIn(docs);
  const matcher = nameMatcher(names);
  const totals: RedactionTotals = { namesKnown: names.length, documents: 0, blocksDropped: 0, blocksChanged: 0, linksDropped: 0, namesReplaced: 0, emailsRemoved: 0 };
  return { docs: docs.map((doc) => withoutInstructorNames(doc, matcher, totals)), totals };
}

/**
 * Writes one site's documents, each at its latest version, as JSON Lines.
 * `limit` keeps the first N documents in key order (for a smaller export).
 */
export async function exportSite(pool: Pool, site: string, outDir: string, limit?: number): Promise<SiteExport> {
  const { rows: latest } = await pool.query<VersionRow & { versions: number }>(
    `SELECT DISTINCT ON (document_key)
            id, site, document_key, version, url, title, course_code, content_hash, removed, crawled_at,
            count(*) OVER (PARTITION BY document_key)::int AS versions
       FROM versions
      WHERE site = $1
      ORDER BY document_key, version DESC`,
    [site],
  );
  const current = latest.filter((r) => !r.removed);
  const kept = limit === undefined ? current : current.slice(0, limit);
  log.info("site read", { site, documents: latest.length, removed: latest.length - current.length, kept: kept.length, limit });

  const lines: string[] = [];
  const summary: SiteExport = { site, file: `${site}.jsonl`, documents: 0, removed: latest.length - current.length, withSeveralVersions: 0, blocks: 0, tables: 0, links: 0, bytes: 0 };
  const write = (doc: ExportDocument): void => {
    lines.push(JSON.stringify(doc));
    summary.documents++;
    summary.blocks += doc.blocks.length;
    summary.tables += doc.blocks.filter((b) => b.type === "table").length;
    summary.links += doc.links.length;
  };
  // A redacted site is read whole first: prose is searched for every instructor the site lists.
  const redact = SITES_WITHOUT_INSTRUCTOR_NAMES.has(site);
  if (redact) log.info("instructors' names and emails will be left out (Stanford's terms restrict republishing)", { site });
  const held: ExportDocument[] = [];
  for (let start = 0; start < kept.length; start += BATCH) {
    const batch = kept.slice(start, start + BATCH);
    for (const stored of await withContent(pool, batch)) {
      if (redact) held.push(stored);
      else write(stored);
    }
    log.debug(redact ? "batch read" : "batch written", { site, from: start, to: start + batch.length });
  }
  if (redact) {
    const { docs, totals } = redactAll(held);
    docs.forEach(write);
    summary.redacted = totals;
    log.info("instructors' names and emails left out", { site, ...totals });
  }
  summary.withSeveralVersions = kept.filter((r) => r.versions > 1).length;
  const path = join(outDir, summary.file);
  await writeFile(path, lines.length > 0 ? `${lines.join("\n")}\n` : "", "utf8");
  summary.bytes = (await stat(path)).size;
  log.info("site exported", { ...summary });
  return summary;
}

export interface VersionsExport {
  site: string;
  documentKey: string;
  id: string;
  file: string;
  versions: ExportDocument[];
}

/** A document with more than one version, as the picker sees it. */
export interface VersionedDocument {
  site: string;
  documentKey: string;
  /** Every version, removal markers included. */
  versions: number;
  /** Versions with content (not removal markers): each one is a real change of content. */
  contentVersions: number;
  /** Its latest version is a removal marker. */
  latestRemoved: boolean;
  lastCrawledAt: Date;
}

/**
 * Which document goes into several-versions.json (pure; unit-tested): the
 * one that shows the most real content changes. In order: the most versions
 * with content; then one whose latest version isn't a removal; then the most
 * versions; then the most recently crawled. A page that only went from one
 * version to "removed" shows no content change, so any document whose
 * content changed comes first.
 */
export function pickMultiVersionDocument(candidates: VersionedDocument[]): VersionedDocument | null {
  const ranked = candidates
    .filter((c) => c.versions > 1)
    .sort(
      (a, b) =>
        b.contentVersions - a.contentVersions ||
        Number(a.latestRemoved) - Number(b.latestRemoved) ||
        b.versions - a.versions ||
        b.lastCrawledAt.getTime() - a.lastCrawledAt.getTime(),
    );
  return ranked[0] ?? null;
}

/**
 * The document for several-versions.json, among these sites' documents
 * (pickMultiVersionDocument decides); null when none has more than one version.
 */
export async function findMultiVersionDocument(pool: Pool, sites: string[]): Promise<{ site: string; documentKey: string } | null> {
  const { rows } = await pool.query<{ site: string; document_key: string; versions: number; content_versions: number; latest_removed: boolean; last_crawled_at: Date }>(
    `SELECT site, document_key,
            count(*)::int AS versions,
            (count(*) FILTER (WHERE NOT removed))::int AS content_versions,
            (array_agg(removed ORDER BY version DESC))[1] AS latest_removed,
            max(crawled_at) AS last_crawled_at
       FROM versions
      WHERE site = ANY($1::text[])
      GROUP BY site, document_key
     HAVING count(*) > 1`,
    [sites],
  );
  const picked = pickMultiVersionDocument(
    rows.map((r) => ({ site: r.site, documentKey: r.document_key, versions: r.versions, contentVersions: r.content_versions, latestRemoved: r.latest_removed, lastCrawledAt: r.last_crawled_at })),
  );
  log.info("documents with several versions", { sites: sites.join(","), candidates: rows.length, picked: picked ? `${picked.site} ${picked.documentKey}` : "none" });
  if (picked) log.info("picked: the most content changes", { ...picked, lastCrawledAt: picked.lastCrawledAt.toISOString() });
  return picked ? { site: picked.site, documentKey: picked.documentKey } : null;
}

/** One document's versions, oldest first, each with its blocks and links (three queries). */
export async function readVersions(pool: Pool, site: string, documentKey: string): Promise<ExportDocument[]> {
  const { rows } = await pool.query<VersionRow>(
    `SELECT id, site, document_key, version, url, title, course_code, content_hash, removed, crawled_at
       FROM versions WHERE site = $1 AND document_key = $2 ORDER BY version`,
    [site, documentKey],
  );
  return withContent(pool, rows);
}

/** One document with every version, oldest first, as pretty-printed JSON. */
export async function exportVersions(pool: Pool, site: string, documentKey: string, outDir: string): Promise<VersionsExport> {
  const stored = await readVersions(pool, site, documentKey);
  if (stored.length === 0) throw new Error(`No document "${documentKey}" on site "${site}".`);
  const redacted = SITES_WITHOUT_INSTRUCTOR_NAMES.has(site) ? redactAll(stored) : undefined;
  const versions = redacted ? redacted.docs : stored;
  if (redacted) log.info("instructors' names and emails left out of the versions", { site, documentKey, ...redacted.totals });
  const result: VersionsExport = { site, documentKey, id: encodeDocumentId(site, documentKey), file: "several-versions.json", versions };
  await writeFile(join(outDir, result.file), `${JSON.stringify({ id: result.id, site, documentKey, versions }, null, 2)}\n`, "utf8");
  log.info("versions exported", { site, documentKey, versions: versions.length, file: result.file });
  return result;
}

export interface ReadmeInput {
  date: string;
  command: string;
  sites: SiteExport[];
  limit?: number;
  versions: VersionsExport | null;
  /** How the multi-version document got its versions, in a sentence or two. */
  versionsNote?: string;
}

/** The export's README (pure; unit-tested). */
export function renderReadme(input: ReadmeInput): string {
  const total = input.sites.reduce((n, s) => n + s.documents, 0);
  const mb = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`;
  const lines = [
    "# Sample data export",
    "",
    `Made on ${input.date} with \`${input.command}\`, from the database the crawls filled. ${total} cleaned documents in all.`,
    "",
    "| Site | File | Documents | Blocks | Tables | Links | Size |",
    "|---|---|---|---|---|---|---|",
    ...input.sites.map((s) => `| ${s.site} | \`${s.file}\` | ${s.documents} | ${s.blocks} | ${s.tables} | ${s.links} | ${mb(s.bytes)} |`),
    "",
  ];
  if (input.limit !== undefined) lines.push(`Each site is cut to its first ${input.limit} documents in key order, to keep the export small.`, "");
  const removed = input.sites.filter((s) => s.removed > 0);
  if (removed.length > 0) lines.push(`Left out: documents whose latest version marks them removed (${removed.map((s) => `${s.site}: ${s.removed}`).join(", ")}).`, "");
  const redacted = input.sites.filter((s) => s.redacted);
  if (redacted.length > 0) {
    lines.push(
      `Instructors' names are removed from ${redacted.map((s) => `\`${s.file}\``).join(", ")} at export (the "Instructors:" paragraphs, the names in each schedule line, the links to instructor pages, and names and email addresses in descriptions and notes), because Stanford's terms restrict republishing. \`contentHash\` is still the hash of the stored document, so it won't match the redacted text.`,
      "",
    );
  }

  lines.push(
    "## One line, one document",
    "",
    "Each line of a `.jsonl` file is one cleaned document at its latest version:",
    "",
    "- `id`: the API's document id (`GET /documents/:id`): base64url of the site and the document key. `site` and `documentKey` give the same two in clear.",
    "- `documentKey`: the page's URL (AUB, Yale), or the course code (Stanford: one course is one document, ADR-010).",
    "- `version`, `url` (the page it was read from), `title`, `courseCode` (Stanford only), `contentHash` (SHA-256 of the cleaned title and blocks), `removed`, `crawledAt`.",
    "- `blocks`: the content in page order: `heading` (with its `level`), `paragraph`, `list` (one item per line), `table` (`header` and `rows` of cells; `text` is the same table as lines).",
    "- `links`: every link in it, in scope or not: `targetUrl` and `text`.",
    "",
  );

  if (input.versions) {
    const v = input.versions;
    lines.push(
      "## A document with several versions",
      "",
      `\`${v.file}\`: \`${v.documentKey}\` on site \`${v.site}\`, with all ${v.versions.length} versions, oldest first (each with its blocks and links).`,
      "",
    );
    if (input.versionsNote) lines.push(input.versionsNote, "");
    lines.push(
      "| Version | Crawled at | Hash | Blocks | What changed (from the version before) |",
      "|---|---|---|---|---|",
      ...v.versions.map((d, i) => {
        return `| ${d.version} | ${d.crawledAt} | ${d.contentHash ? `\`${d.contentHash.slice(0, 12)}\`` : "none"} | ${d.blocks.length} | ${cell(describeChange(v.versions[i - 1], d))} |`;
      }),
      "",
    );
  }
  return lines.join("\n");
}

/**
 * What changed from one version to the next, in one line (pure; unit-tested).
 * Two versions differ in their title or their blocks, because that's what
 * the hash covers (ADR-008). A changed block is paired with the block it
 * replaced; for a table, only the rows that changed are named.
 */
export function describeChange(previous: ExportDocument | undefined, current: ExportDocument): string {
  if (current.removed) return "marked removed: the site answered 404 or 410";
  const tables = current.blocks.filter((b) => b.type === "table").length;
  const size = `${current.blocks.length} blocks (${tables} table${tables === 1 ? "" : "s"}), ${current.links.length} links`;
  if (!previous) return `first version: ${size}`;
  if (previous.removed) return `back after a removal: ${size}`;

  const changes: string[] = [];
  if (previous.title !== current.title) changes.push(`title ${quoteChange(previous.title, current.title)}`);
  const { dropped, added } = difference(previous.blocks, current.blocks, blockKey);
  for (const block of added) {
    const replaced = dropped.findIndex((old) => old.type === block.type);
    if (replaced === -1) {
      changes.push(`${block.type} added: "${excerpt(block.text)}"`);
      continue;
    }
    const [old] = dropped.splice(replaced, 1);
    changes.push(block.type === "table" ? tableChange(old!, block) : `${block.type} changed: ${quoteChange(old!.text, block.text)}`);
  }
  for (const block of dropped) changes.push(`${block.type} dropped: "${excerpt(block.text)}"`);
  return changes.length > 0 ? changes.join("; ") : "no change in the title or the blocks";
}

/** The rows that changed in a table (and its header, if it did). */
function tableChange(old: ExportBlock, now: ExportBlock): string {
  const row = (cells: string[]): string => cells.join(" | ");
  const parts: string[] = [];
  if (row(old.header ?? []) !== row(now.header ?? [])) parts.push(`header ${quoteChange(row(old.header ?? []), row(now.header ?? []))}`);
  const { dropped, added } = difference((old.rows ?? []).map(row), (now.rows ?? []).map(row), (r) => r);
  for (let i = 0; i < Math.max(dropped.length, added.length); i++) {
    if (dropped[i] !== undefined && added[i] !== undefined) parts.push(`row "${excerpt(dropped[i]!)}" now "${excerpt(added[i]!)}"`);
    else if (added[i] !== undefined) parts.push(`row added "${excerpt(added[i]!)}"`);
    else parts.push(`row dropped "${excerpt(dropped[i]!)}"`);
  }
  return `table changed: ${parts.join(", ") || "the same cells, laid out differently"}`;
}

/** Items of `before` missing from `after` (dropped) and of `after` missing from `before` (added), counting repeats, in order. */
function difference<T>(before: T[], after: T[], key: (item: T) => string): { dropped: T[]; added: T[] } {
  const left = new Map<string, number>();
  for (const item of before) left.set(key(item), (left.get(key(item)) ?? 0) + 1);
  const added: T[] = [];
  for (const item of after) {
    const n = left.get(key(item)) ?? 0;
    if (n > 0) left.set(key(item), n - 1);
    else added.push(item);
  }
  const dropped = before.filter((item) => {
    const n = left.get(key(item)) ?? 0;
    if (n === 0) return false;
    left.set(key(item), n - 1);
    return true;
  });
  return { dropped, added };
}

function blockKey(block: ExportBlock): string {
  return JSON.stringify([block.type, block.level, block.text, block.header, block.rows]);
}

/** "old" → "new", trimmed to the part that differs when the texts are long. */
function quoteChange(before: string, after: string): string {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const CONTEXT = 30;
  const part = (text: string): string => {
    if (text.length <= 160) return text;
    const from = Math.max(0, start - CONTEXT);
    const to = Math.min(text.length, text.length - end + CONTEXT);
    return `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
  };
  return `"${excerpt(part(before), 200)}" → "${excerpt(part(after), 200)}"`;
}

function excerpt(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Text that is safe inside one Markdown table cell. */
function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

/** Where the test site serves its copy of the AUB admissions page (src/testserver/copies). */
export const AUB_COPY_PATH = "/copies/aub-admissions/";

/** Said in the README when the multi-version document is the test site's copy of the AUB admissions page. */
export const AUB_COPY_NOTE = [
  "**What it is:** a copy of a real AUB page, the undergraduate admissions page of the AUB catalogue 2026-27 (https://www.aub.edu/registrar/catalogue2026-27/ug/pages/admissions.aspx), as downloaded on December 2, 2026. It was served by the local test site (`testsite`, at the test server's address), not by aub.edu, and is labelled as a copy in its title and its first paragraph. Its text is AUB's (the copy keeps only the page's content, and its links still point to aub.edu); the edits below were made on the test server.",
  "",
  "**How it got its versions:** the real catalogs didn't change between our crawls, and the brief allows serving a copy of a page locally and editing it between crawls. `npm run prove:aub-copy` crawled it three times through the queue and the workers, like any other page, and edited it on the test server (`/__replace`) between crawls: before crawl 2, one deadline in its table changed (the regular admission deadline for the fall term of 2027-28, December 20, 2026, became January 10, 2027); before crawl 3, a paragraph was added under that table. Each crawl found new content (a new hash), so each made a new version, with its blocks (the table included) and its links.",
].join("\n");

/** Said in the README when the multi-version document comes from the local test site and no note is given. */
export const TEST_SITE_NOTE =
  "It comes from the local test site (`testsite`), not a real one: the real catalogs didn't change between our crawls. The brief allows serving a copy of a page locally and editing it between crawls. The page's text was changed on the test server (`/__edit`) between crawls that ran through the queue and the workers like any other; each crawl whose cleaned content differed made a new version, and an unchanged one made none.";

/** How the multi-version document got its versions, when the command line gives no note. */
export function defaultVersionsNote(versions: Pick<VersionsExport, "site" | "documentKey"> | null): string | undefined {
  if (versions?.site !== "testsite") return undefined;
  return pathOf(versions.documentKey).startsWith(AUB_COPY_PATH) ? AUB_COPY_NOTE : TEST_SITE_NOTE;
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

export interface ExportOptions {
  outDir: string;
  sites: string[];
  limit?: number;
  /** The multi-version document; found automatically when not given. */
  versionsOf?: { site: string; documentKey: string };
  /** How it got its versions; defaultVersionsNote() when none is given. */
  versionsNote?: string;
  command: string;
  now?: Date;
}

export interface ExportResult {
  sites: SiteExport[];
  versions: VersionsExport | null;
  readme: string;
}

/** The whole export: one file per site, the multi-version document, the README. */
export async function exportAll(pool: Pool, options: ExportOptions): Promise<ExportResult> {
  await mkdir(options.outDir, { recursive: true });
  log.info("export starting", { outDir: options.outDir, sites: options.sites.join(","), limit: options.limit });
  const sites: SiteExport[] = [];
  for (const site of options.sites) sites.push(await exportSite(pool, site, options.outDir, options.limit));

  // The exported sites, plus the local test site (where a document's versions can be made on purpose).
  // Never the integration tests' own sites (test-*), which may be left behind.
  const target = options.versionsOf ?? (await findMultiVersionDocument(pool, [...new Set([...options.sites, "testsite"])]));
  if (!options.versionsOf) log.info("multi-version document picked (the most content changes)", { ...(target ?? { found: false }) });
  const versions = target ? await exportVersions(pool, target.site, target.documentKey, options.outDir) : null;
  if (!versions) log.warn("no document has more than one version: several-versions.json not written");

  const readme = renderReadme({
    date: (options.now ?? new Date()).toISOString().slice(0, 10),
    command: options.command,
    sites,
    limit: options.limit,
    versions,
    versionsNote: options.versionsNote ?? defaultVersionsNote(versions),
  });
  await writeFile(join(options.outDir, "README.md"), readme, "utf8");
  log.info("export finished", { outDir: options.outDir, documents: sites.reduce((n, s) => n + s.documents, 0), bytes: sites.reduce((n, s) => n + s.bytes, 0) });
  return { sites, versions, readme };
}
