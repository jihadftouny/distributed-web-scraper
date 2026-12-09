/**
 * The API's answers, as the UI reads them. They copy the Zod schemas in
 * src/api/schemas.ts (the same names), which the OpenAPI document at
 * /api/openapi.json is made from. A field the UI doesn't read is left out.
 */

export type Role = "admin" | "viewer";

export interface User {
  username: string;
  role: Role;
  /** When the token (and the cookie) runs out: an hour after login. */
  expiresAt: string;
}

export interface Site {
  id: string;
  name: string;
  render: "static" | "browser";
}

export interface CrawlProgress {
  admitted: number;
  done: number;
  failed: number;
  pending: number;
  finished: boolean;
}

/**
 * ADR-018. incremental: each page's saved ETag / Last-Modified are sent back,
 * so an unchanged page can answer 304. full: every page is downloaded again.
 * Either way only changed content makes a new version.
 */
export type CrawlMode = "incremental" | "full";

export interface Crawl {
  id: string;
  siteId: string;
  maxPages: number;
  maxDepth: number;
  mode: CrawlMode;
  startedAt: string;
  progress: CrawlProgress;
}

export type UrlResult = "failed" | "done" | "pending" | "all";

export interface CrawlUrl {
  url: string;
  result: "done" | "failed" | "pending";
  jobId: string;
  /** A failed URL's last error; null otherwise. */
  reason: string | null;
  attempts: number | null;
  failedAt: string | null;
}

export interface CrawlDetail {
  crawl: Crawl;
  result: UrlResult;
  /** URLs with this result (the list stops at `limit`). */
  total: number;
  urls: CrawlUrl[];
}

export interface StartedCrawl {
  crawl: Crawl;
  queued: number;
  refused: string[];
}

export interface QueueStatus {
  length: number;
  waiting: number;
  delayed: number;
  active: number;
  failed: number;
  completed: number;
  workers: { count: number; names: string[] };
}

export interface Health {
  status: "ok" | "degraded";
  checks: { postgres: "ok" | "down"; redis: "ok" | "down" };
  /** Null when Redis is down. */
  queue: QueueStatus | null;
}

export interface DeadLetter {
  jobId: string;
  crawlId: string;
  siteId: string;
  url: string;
  lastError: string;
  attempts: number;
  failedAt: string | null;
}

export interface DocumentSummary {
  id: string;
  site: string;
  documentKey: string;
  version: number;
  url: string;
  title: string;
  removed: boolean;
  courseCode: string | null;
  crawledAt: string;
}

export interface DocumentList {
  items: DocumentSummary[];
  /** Pass as `after` for the next page; null on the last page. */
  nextAfter: string | null;
}

export interface Block {
  type: "heading" | "paragraph" | "list" | "table";
  /** A heading's level (1 to 6); null otherwise. */
  level: number | null;
  /** A list: one item per line. */
  text: string;
  /** A table's header row (empty when it has none); null otherwise. */
  header: string[] | null;
  /** A table's rows of cells; null otherwise. */
  rows: string[][] | null;
}

export interface DocumentDetail extends DocumentSummary {
  latestVersion: number;
  contentHash: string | null;
  /** The raw page it was read from: GET /pages/{pageId}/raw. */
  pageId: number | null;
  blocks: Block[];
  links: Array<{ targetUrl: string; text: string }>;
}

export interface VersionSummary {
  version: number;
  title: string;
  url: string;
  removed: boolean;
  contentHash: string | null;
  crawledAt: string;
  blockCount: number;
}

export interface VersionList {
  id: string;
  site: string;
  documentKey: string;
  /** Newest first. */
  versions: VersionSummary[];
}

export interface RawPage {
  id: number;
  url: string;
  finalUrl: string;
  statusCode: number;
  contentType: string | null;
  bytes: number;
  renderMode: "static" | "browser";
  fetchedAt: string;
  /** The page as downloaded. Shown as text only, never as HTML. */
  html: string;
}

export interface SearchHit {
  id: string;
  site: string;
  url: string;
  title: string;
  version: number;
  rank: number;
  /** HTML-escaped by the API, the matched words wrapped in <mark>: safe to render as HTML. */
  snippet: string;
}

export interface SearchResult {
  q: string;
  site: string | null;
  page: number;
  limit: number;
  total: number;
  items: SearchHit[];
}

// ---- Phase 2: questions and the knowledge graph ----

export type AskMode = "rag" | "graph";

export interface Citation {
  n: number;
  url: string;
  title: string;
  snippet: string;
  snippetVerified: boolean;
  chunkId: string;
}

export interface SourceHit {
  chunkId: string;
  site: string;
  url: string;
  title: string;
  version: number;
  snippet: string;
  vectorRank: number | null;
  keywordRank: number | null;
}

export interface GraphNode {
  id: string;
  type: string;
  key: string;
  name: string;
  props: Record<string, unknown>;
  depth: number;
}

export interface GraphEdge {
  id: string;
  type: string;
  src: string;
  dst: string;
  props: Record<string, unknown>;
  evidence: { chunkId: string; url: string; span: string; version: number } | null;
  sources?: { url: string; span: string }[];
}

export interface Subgraph {
  seeds: string[];
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface AskAnswer {
  question: string;
  mode: AskMode;
  answer: string;
  refused: boolean;
  citations: Citation[];
  sources: SourceHit[];
  facts?: string[];
  subgraph?: Subgraph;
  costUsd: number;
  durationMs: number;
}

export interface GraphNodeHit {
  id: string;
  type: string;
  key: string;
  name: string;
  props: Record<string, unknown>;
  edges: number;
}
