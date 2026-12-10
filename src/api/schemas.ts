import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";

import { SITES } from "../crawler/sites/index.js";
import { CRAWL_MODES, DEFAULT_CRAWL_MODE } from "../crawler/types.js";

/**
 * Every shape the API reads or writes, as Zod schemas.
 *
 * - The input schemas (bodies, path and query parameters) are what the routes
 *   check every request against: a wrong field is a 400 that names it.
 * - The output schemas give the routes their TypeScript types, so a response
 *   that drifts from its schema doesn't compile.
 * - Both go into the OpenAPI document (openapi.ts), so the docs are made from
 *   the same schemas the code runs, not written a second time.
 */
extendZodWithOpenApi(z);

// ---- shared pieces ------------------------------------------------------------

const timestamp = z.string().datetime().openapi({ example: "2026-12-02T10:00:00.000Z" });

/** Any site id stored in the database ("aub"); the filters don't insist on a configured site. */
const siteFilter = z
  .string()
  .regex(/^[a-z0-9-]{1,64}$/, "is not a site id")
  .openapi({ description: "Only this site (aub, stanford, yale, testsite).", example: "aub" });

const siteIds = Object.keys(SITES) as [string, ...string[]];

/** A number from the query string ("?limit=20" arrives as text). */
const pageSize = (fallback: number, max: number) =>
  z.coerce.number().int().min(1).max(max).default(fallback).openapi({ description: `How many per page: 1 to ${max} (default ${fallback}).` });

/** "true" or "false" in the query string (z.coerce.boolean would read "false" as true). */
const queryBoolean = z
  .enum(["true", "false"])
  .transform((value) => value === "true")
  .openapi({ type: "boolean" });

export const ErrorBody = z
  .object({
    error: z.string(),
    issues: z.array(z.object({ path: z.string(), message: z.string() })).optional().openapi({ description: "Which input fields were wrong (400 only)." }),
  })
  .openapi("Error");

// ---- auth (ADR-013, ADR-016) ----------------------------------------------------

export const LoginBody = z
  .object({ username: z.string().min(1).max(100), password: z.string().min(1).max(200) })
  .openapi("LoginBody", { example: { username: "admin", password: "<the admin password: your .env's ADMIN_PASSWORD, or the one in the API's start-up log>" } });

export const User = z
  .object({
    username: z.string(),
    role: z.enum(["admin", "viewer"]).openapi({ description: "admin: starts crawls and handles failed jobs, and can do everything a viewer can. viewer: read-only." }),
    expiresAt: timestamp.openapi({ description: "When the token (and the cookie) runs out: an hour after login." }),
  })
  .openapi("User");
export type User = z.infer<typeof User>;

export const LoginResult = z
  .object({
    token: z.string().openapi({ description: "The JWT, for scripts and Swagger to send as a Bearer token. The browser doesn't need it: the same token is in the HttpOnly cookie." }),
    user: User,
  })
  .openapi("LoginResult");

// ---- sites (what the UI needs, ADR-014) ---------------------------------------------

export const Site = z
  .object({
    id: z.string().openapi({ description: "What POST /crawls and the `site` filters take.", example: "aub" }),
    name: z.string().openapi({ example: "AUB Catalogue 2026-27" }),
    render: z.enum(["static", "browser"]).openapi({ description: "static: plain HTTP requests. browser: a headless browser runs each page's JavaScript (slower)." }),
  })
  .openapi("Site");
export type Site = z.infer<typeof Site>;

export const SiteList = z.object({ items: z.array(Site) }).openapi("SiteList");

// ---- crawls (ADR-014, ADR-015) --------------------------------------------------

export const CrawlsQuery = z.object({ site: siteFilter.optional(), limit: pageSize(20, 100) });

export const CrawlIdParams = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "is not a crawl id").openapi({ example: "cmip1k2x3a9f3c1" }) });

export const CrawlQuery = z.object({
  result: z
    .enum(["failed", "done", "pending", "all"])
    .default("failed")
    .openapi({ description: "Which of the crawl's URLs to list (default failed: the errors, with their reasons)." }),
  limit: pageSize(100, 1000),
});

/** ADR-018: what a crawl does with the pages it already has. */
const crawlMode = z.enum(CRAWL_MODES).openapi({
  description:
    "incremental (the default): each page's saved ETag and Last-Modified are sent back, so an unchanged page can answer 304 and isn't downloaded again. full: neither is sent, so every page is downloaded again. Either way a document gets a new version only when its cleaned content's hash changed.",
});

export const StartCrawlBody = z
  .object({
    site: z.enum(siteIds),
    maxPages: z.number().int().min(1).max(10_000).default(20).openapi({ description: "Page limit: URLs admitted into the crawl, the start URLs included." }),
    maxDepth: z.number().int().min(0).max(20).default(2).openapi({ description: "Links followed from a start URL (0: the start URLs only)." }),
    mode: crawlMode.default(DEFAULT_CRAWL_MODE),
  })
  .openapi("StartCrawl", { example: { site: "aub", maxPages: 20, maxDepth: 2, mode: "incremental" } });

export const CrawlProgress = z
  .object({
    admitted: z.number().int(),
    done: z.number().int(),
    failed: z.number().int(),
    pending: z.number().int().openapi({ description: "Admitted, not done or failed yet." }),
    finished: z.boolean().openapi({ description: "Every admitted URL is done or failed." }),
  })
  .openapi("CrawlProgress");

export const Crawl = z
  .object({ id: z.string(), siteId: z.string(), maxPages: z.number().int(), maxDepth: z.number().int(), mode: crawlMode, startedAt: timestamp, progress: CrawlProgress })
  .openapi("Crawl");
export type Crawl = z.infer<typeof Crawl>;

export const CrawlList = z.object({ items: z.array(Crawl) }).openapi("CrawlList");

export const CrawlUrl = z
  .object({
    url: z.string(),
    result: z.enum(["done", "failed", "pending"]),
    jobId: z.string().openapi({ description: "The URL's job in this crawl: what POST /dlq/{id}/retry takes." }),
    reason: z.string().nullable().openapi({ description: "A failed URL's last error; null otherwise." }),
    attempts: z.number().int().nullable(),
    failedAt: timestamp.nullable(),
  })
  .openapi("CrawlUrl");
export type CrawlUrl = z.infer<typeof CrawlUrl>;

export const CrawlDetail = z
  .object({
    crawl: Crawl,
    result: z.enum(["failed", "done", "pending", "all"]),
    total: z.number().int().openapi({ description: "URLs with this result (the list stops at `limit`)." }),
    urls: z.array(CrawlUrl),
  })
  .openapi("CrawlDetail");

export const StartedCrawl = z
  .object({
    crawl: Crawl,
    queued: z.number().int().openapi({ description: "Start URLs queued." }),
    refused: z.array(z.string()).openapi({ description: "Start URLs refused by scope or robots.txt (the API's log says which)." }),
  })
  .openapi("StartedCrawl");

// ---- documents and versions (ADR-008 to ADR-010, ADR-014) ---------------------------

const documentId = z
  .string()
  .min(1)
  .max(4000)
  .openapi({ description: "A document's id: its site and document key, base64url-encoded (as the lists return it).", example: "YXViCmh0dHBzOi8vd3d3LmF1Yi5lZHUv" });

export const DocumentsQuery = z.object({
  site: siteFilter.optional(),
  removed: queryBoolean.optional().openapi({ description: "true: only documents whose latest version is marked removed; false: only current ones; absent: both." }),
  after: documentId.optional().openapi({ description: "Keyset paging: the `nextAfter` of the previous page. Absent: the first page." }),
  limit: pageSize(20, 100),
});

export const DocumentIdParams = z.object({ id: documentId });

export const DocumentQuery = z.object({
  version: z.coerce.number().int().min(1).optional().openapi({ description: "This version instead of the latest." }),
});

export const DocumentSummary = z
  .object({
    id: z.string(),
    site: z.string(),
    documentKey: z.string().openapi({ description: "The page's URL; a Stanford course's code." }),
    version: z.number().int().openapi({ description: "The latest version's number (also how many versions there are)." }),
    url: z.string().openapi({ description: "The page it was read from." }),
    title: z.string(),
    removed: z.boolean().openapi({ description: "The latest version is a removal marker: the site answered 404 or 410." }),
    courseCode: z.string().nullable(),
    crawledAt: timestamp,
  })
  .openapi("DocumentSummary");
export type DocumentSummary = z.infer<typeof DocumentSummary>;

export const DocumentList = z
  .object({
    items: z.array(DocumentSummary),
    nextAfter: z.string().nullable().openapi({ description: "Pass as `after` for the next page; null on the last page." }),
  })
  .openapi("DocumentList");
export type DocumentList = z.infer<typeof DocumentList>;

export const Block = z
  .object({
    type: z.enum(["heading", "paragraph", "list", "table"]),
    level: z.number().int().nullable().openapi({ description: "A heading's level (1 to 6); null otherwise." }),
    text: z.string().openapi({ description: "A list: one item per line. A table: one row per line, cells joined by ' | '." }),
    header: z.array(z.string()).nullable().openapi({ description: "A table's header row (empty when it has none); null otherwise." }),
    rows: z.array(z.array(z.string())).nullable().openapi({ description: "A table's rows of cells; null otherwise." }),
  })
  .openapi("Block");
export type Block = z.infer<typeof Block>;

export const DocumentLink = z.object({ targetUrl: z.string(), text: z.string() }).openapi("DocumentLink");

export const DocumentDetail = DocumentSummary.extend({
  version: z.number().int().openapi({ description: "The version shown." }),
  latestVersion: z.number().int(),
  removed: z.boolean().openapi({ description: "This version is a removal marker (no blocks, no links)." }),
  contentHash: z.string().nullable().openapi({ description: "SHA-256 of the cleaned title and blocks; null on a removal marker." }),
  pageId: z.number().int().nullable().openapi({ description: "The raw page it was read from: GET /pages/{pageId}/raw." }),
  blocks: z.array(Block),
  links: z.array(DocumentLink),
}).openapi("DocumentDetail");
export type DocumentDetail = z.infer<typeof DocumentDetail>;

export const VersionSummary = z
  .object({
    version: z.number().int(),
    title: z.string(),
    url: z.string(),
    removed: z.boolean(),
    contentHash: z.string().nullable(),
    crawledAt: timestamp,
    blockCount: z.number().int(),
  })
  .openapi("VersionSummary");

export const VersionList = z
  .object({ id: z.string(), site: z.string(), documentKey: z.string(), versions: z.array(VersionSummary).openapi({ description: "Newest first." }) })
  .openapi("VersionList");
export type VersionList = z.infer<typeof VersionList>;

export const PageIdParams = z.object({ id: z.coerce.number().int().positive().openapi({ example: 42 }) });

export const RawPage = z
  .object({
    id: z.number().int(),
    url: z.string(),
    site: z.string(),
    finalUrl: z.string().openapi({ description: "Where redirects ended." }),
    statusCode: z.number().int(),
    contentType: z.string().nullable(),
    etag: z.string().nullable(),
    lastModified: z.string().nullable(),
    bytes: z.number().int(),
    renderMode: z.enum(["static", "browser"]),
    fetchedAt: timestamp,
    durationMs: z.number().int(),
    html: z.string().openapi({ description: "The page as downloaded (the latest download of this URL). Sent as JSON text, never served as a page." }),
  })
  .openapi("RawPage");
export type RawPage = z.infer<typeof RawPage>;

// ---- search (ADR-012, ADR-014) ---------------------------------------------------

export const SearchQuery = z.object({
  q: z
    .string()
    .trim()
    .min(1, "is empty")
    .max(200)
    .openapi({ description: 'Words to find. Web-search syntax: "a phrase", or, -excluded.', example: "machine learning" }),
  site: siteFilter.optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1).openapi({ description: "Page number, from 1 (results are sorted by how well they match)." }),
  limit: pageSize(20, 50),
});

export const SearchHit = z
  .object({
    id: z.string(),
    site: z.string(),
    documentKey: z.string(),
    url: z.string(),
    title: z.string(),
    version: z.number().int().openapi({ description: "The latest version: the one searched." }),
    crawledAt: timestamp,
    rank: z.number().openapi({ description: "How well it matches (higher is better; a match in the title counts more)." }),
    snippet: z.string().openapi({ description: "The best-matching passage, HTML-escaped, the matched words wrapped in <mark>...</mark>: safe to render as HTML." }),
  })
  .openapi("SearchHit");
export type SearchHit = z.infer<typeof SearchHit>;

export const SearchResult = z
  .object({
    q: z.string(),
    site: z.string().nullable(),
    page: z.number().int(),
    limit: z.number().int(),
    total: z.number().int().openapi({ description: "Matching documents, all pages together." }),
    items: z.array(SearchHit),
  })
  .openapi("SearchResult");
export type SearchResult = z.infer<typeof SearchResult>;

// ---- dead-letter queue (ADR-006) ---------------------------------------------------

export const DlqQuery = z.object({ crawlId: CrawlIdParams.shape.id.optional().openapi({ description: "Only this crawl's failed jobs." }) });

export const JobIdParams = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "is not a job id") });

export const DeadLetter = z
  .object({
    jobId: z.string(),
    crawlId: z.string(),
    siteId: z.string(),
    url: z.string(),
    lastError: z.string(),
    attempts: z.number().int(),
    failedAt: timestamp.nullable(),
  })
  .openapi("DeadLetter");

export const DeadLetterList = z.object({ items: z.array(DeadLetter).openapi({ description: "Newest first." }) }).openapi("DeadLetterList");

export const RetryResult = z.object({ retried: DeadLetter }).openapi("RetryResult");

// ---- health (public) ------------------------------------------------------------

export const QueueStatusBody = z
  .object({
    length: z.number().int().openapi({ description: "Jobs still to run: waiting, plus retries waiting out their delay." }),
    waiting: z.number().int(),
    delayed: z.number().int(),
    active: z.number().int(),
    failed: z.number().int().openapi({ description: "The dead-letter queue." }),
    completed: z.number().int(),
    workers: z.object({ count: z.number().int().openapi({ description: "Worker containers connected now." }), names: z.array(z.string()) }),
  })
  .openapi("QueueStatus");

export const Health = z
  .object({
    status: z.enum(["ok", "degraded"]),
    service: z.literal("api"),
    time: timestamp,
    checks: z.object({ postgres: z.enum(["ok", "down"]), redis: z.enum(["ok", "down"]) }),
    queue: QueueStatusBody.nullable().openapi({ description: "Null when Redis is down." }),
  })
  .openapi("Health");
export type Health = z.infer<typeof Health>;

// ---- Phase 2: questions and the graph (viewer and up) --------------------------------------

const chunkSetting = z.coerce
  .number()
  .int()
  .refine((n) => n === 1 || n === 2, "is 1 or 2")
  .default(1)
  .openapi({ type: "integer", enum: [1, 2], description: "Chunking setting (ADR-022): 1, about 500 tokens (default); 2, about 200." });

export const HybridQuery = z.object({
  q: z.string().trim().min(1, "is empty").max(500).openapi({ description: "The question or words to find.", example: "machine learning prerequisites" }),
  site: siteFilter.optional(),
  setting: chunkSetting,
  k: z.coerce.number().int().min(1).max(40).default(10).openapi({ description: "How many results: 1 to 40 (default 10)." }),
});

export const HybridHit = z
  .object({
    chunkId: z.string(),
    site: z.string(),
    url: z.string(),
    title: z.string(),
    headingPath: z.array(z.string()),
    version: z.number().int(),
    snippet: z.string().openapi({ description: "The chunk's first 300 characters." }),
    vectorRank: z.number().int().nullable().openapi({ description: "Its place in the vector list (1 is closest); null when not in it." }),
    keywordRank: z.number().int().nullable().openapi({ description: "Its place in the keyword list; null when not in it." }),
    score: z.number().openapi({ description: "Reciprocal rank fusion: the sum of 1 / (60 + rank) over both lists." }),
  })
  .openapi("HybridHit");

export const HybridResult = z.object({ q: z.string(), results: z.array(HybridHit) }).openapi("HybridResult");

export const AskBody = z
  .object({
    question: z.string().trim().min(3, "is too short").max(500),
    mode: z.enum(["rag", "graph"]).default("rag").openapi({ description: "rag: hybrid retrieval; graph: the knowledge graph first, then the chunks behind its facts (Part C)." }),
    site: siteFilter.optional(),
    setting: chunkSetting,
    k: z.number().int().min(1).max(20).default(8),
  })
  .openapi("AskBody");

const GraphNodeBody = z.object({ id: z.string(), type: z.string(), key: z.string(), name: z.string(), props: z.record(z.unknown()), depth: z.number().int() }).openapi("GraphNode");
const GraphEdgeBody = z
  .object({
    id: z.string(),
    type: z.string(),
    src: z.string(),
    dst: z.string(),
    props: z.record(z.unknown()),
    evidence: z.object({ chunkId: z.string(), url: z.string(), span: z.string(), version: z.number().int() }).nullable(),
    sources: z.array(z.object({ url: z.string(), span: z.string() })).optional().openapi({ description: "Every source URL that supports the edge, with its sentence." }),
  })
  .openapi("GraphEdge");
export const SubgraphBody = z.object({ seeds: z.array(z.string()), nodes: z.array(GraphNodeBody), edges: z.array(GraphEdgeBody) }).openapi("Subgraph");

export const AskResult = z
  .object({
    question: z.string(),
    mode: z.enum(["rag", "graph"]),
    answer: z.string(),
    refused: z.boolean(),
    citations: z.array(z.object({ n: z.number().int(), url: z.string(), title: z.string(), snippet: z.string(), snippetVerified: z.boolean(), chunkId: z.string() })),
    removedCitations: z.array(z.number().int()),
    sources: z.array(HybridHit).openapi({ description: "The chunks given to the model, numbered from 1 in this order." }),
    facts: z.array(z.string()).optional().openapi({ description: "Graph mode: the facts given to the model." }),
    subgraph: SubgraphBody.optional().openapi({ description: "Graph mode: the subgraph the answer used." }),
    costUsd: z.number(),
    rerankCostUsd: z.number().optional().openapi({ description: "With re-ranking on (RERANK=gemini): the ranking call's cost, included in costUsd." }),
    durationMs: z.number().int(),
  })
  .openapi("AskResult");

export const GraphNodesQuery = z.object({
  q: z.string().trim().min(1, "is empty").max(100).openapi({ description: "A name, an alias or a course code.", example: "CPSC 3700" }),
  type: z.enum(["Course", "Instructor", "Department", "Program", "Topic"]).optional(),
  limit: pageSize(20, 50),
});
export const GraphNodeList = z
  .object({ items: z.array(z.object({ id: z.string(), type: z.string(), key: z.string(), name: z.string(), props: z.record(z.unknown()), edges: z.number().int() })) })
  .openapi("GraphNodeList");

export const NodeIdParams = z.object({ id: z.string().regex(/^\d{1,18}$/, "is not a node id").openapi({ example: "42" }) });
export const NeighborsQuery = z.object({
  depth: z.coerce.number().int().min(1).max(3).default(1).openapi({ description: "Hops from the node: 1 to 3 (default 1)." }),
  view: z.enum(["around", "bracket"]).default("around").openapi({ description: "around (default): every edge type, in both directions. bracket: prerequisites downwards and the courses it unlocks upwards along REQUIRES for depth hops, plus the node's other edges at one hop (the Graph page)." }),
});
