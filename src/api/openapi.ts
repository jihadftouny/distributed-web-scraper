import { OpenAPIRegistry, OpenApiGeneratorV3, type RouteConfig } from "@asteasolutions/zod-to-openapi";
import type { ZodTypeAny } from "zod";

import { TOKEN_COOKIE, TOKEN_LIFETIME_S } from "./auth.js";
import {
  AskBody,
  AskResult,
  GraphNodeList,
  GraphNodesQuery,
  HybridQuery,
  HybridResult,
  NeighborsQuery,
  NodeIdParams,
  SubgraphBody,
  CrawlDetail,
  CrawlIdParams,
  CrawlList,
  CrawlQuery,
  CrawlsQuery,
  DeadLetterList,
  DlqQuery,
  DocumentDetail,
  DocumentIdParams,
  DocumentList,
  DocumentQuery,
  DocumentsQuery,
  ErrorBody,
  Health,
  JobIdParams,
  LoginBody,
  LoginResult,
  PageIdParams,
  RawPage,
  RetryResult,
  SearchQuery,
  SearchResult,
  SiteList,
  StartCrawlBody,
  StartedCrawl,
  User,
  VersionList,
} from "./schemas.js";

/**
 * The OpenAPI document (served at /openapi.json, shown at /docs). Each
 * endpoint is listed once below with who may call it; its parameters and
 * answers are the Zod schemas the routes run (schemas.ts).
 *
 * Each operation carries its role twice: in its description (what Swagger
 * shows) and as `x-role` (what the tests read to check every endpoint
 * answers 401 and 403 as documented).
 */

export type Access = "public" | "viewer" | "admin";

interface Endpoint {
  method: "get" | "post";
  /** OpenAPI's spelling: /crawls/{id} (Express's is /crawls/:id). */
  path: string;
  access: Access;
  tag: string;
  summary: string;
  description?: string;
  request?: RouteConfig["request"];
  ok: { status: number; description: string; schema?: ZodTypeAny };
  /**
   * Answers besides the success and the ones added for every endpoint (400
   * when there's an input to check, 401 when secured, 403 when admin-only).
   * A string is the description of an Error body.
   */
  errors?: Record<number, string | { description: string; schema: ZodTypeAny }>;
}

const json = (schema: ZodTypeAny) => ({ "application/json": { schema } });

const ENDPOINTS: Endpoint[] = [
  {
    method: "get",
    path: "/health",
    access: "public",
    tag: "health",
    summary: "Health, queue length and active workers",
    description: "Postgres and Redis reachable, the queue's counts and the worker containers connected. 503 when Postgres or Redis is down.",
    ok: { status: 200, description: "Everything reachable.", schema: Health },
    errors: { 503: { description: "Postgres or Redis is down: the same body, with status degraded.", schema: Health } },
  },
  {
    method: "post",
    path: "/auth/login",
    access: "public",
    tag: "auth",
    summary: "Sign in",
    description: `Checks the username and password, then returns a JWT valid for ${TOKEN_LIFETIME_S / 60} minutes and also sets it in the \`${TOKEN_COOKIE}\` cookie (HttpOnly, SameSite=Strict). The browser sends the cookie by itself; scripts send the returned token as a Bearer token.`,
    request: { body: { content: json(LoginBody), required: true } },
    ok: { status: 200, description: "Signed in. Sets the cookie.", schema: LoginResult },
    errors: { 401: "Wrong username or password." },
  },
  {
    method: "get",
    path: "/auth/me",
    access: "viewer",
    tag: "auth",
    summary: "Who is signed in",
    description: "The user and role in the token, and when it runs out. The UI asks this after a page reload (ADR-016).",
    ok: { status: 200, description: "The signed-in user.", schema: User },
  },
  {
    method: "post",
    path: "/auth/logout",
    access: "viewer",
    tag: "auth",
    summary: "Sign out",
    description: "Clears the cookie. A token copied elsewhere stays valid until it expires (at most an hour).",
    ok: { status: 204, description: "Signed out: the cookie is cleared." },
  },
  {
    method: "get",
    path: "/sites",
    access: "viewer",
    tag: "crawls",
    summary: "The sites the crawler knows",
    description: "Each site's id (what POST /crawls and the `site` filters take), its name, and how its pages are fetched. The UI's dashboard rows and start-crawl form read it.",
    ok: { status: 200, description: "The sites, in the crawler's order.", schema: SiteList },
  },
  {
    method: "get",
    path: "/crawls",
    access: "viewer",
    tag: "crawls",
    summary: "Recent crawls, newest first",
    description: "Each with its progress. `?site=aub&limit=1` is that site's latest crawl (the dashboard's row per site).",
    request: { query: CrawlsQuery },
    ok: { status: 200, description: "The crawls, newest first.", schema: CrawlList },
  },
  {
    method: "post",
    path: "/crawls",
    access: "admin",
    tag: "crawls",
    summary: "Start a crawl",
    description:
      "Creates a crawl and queues the site's start URLs (after the scope and robots.txt checks); the workers do the rest. `mode` (ADR-018): **incremental** (the default) sends back each page's saved ETag and Last-Modified, so an unchanged page can answer 304 and isn't downloaded again; **full** sends neither, so every page is downloaded again. Either way only documents whose cleaned content changed get a new version.",
    request: { body: { content: json(StartCrawlBody), required: true } },
    ok: { status: 201, description: "The crawl was created.", schema: StartedCrawl },
  },
  {
    method: "get",
    path: "/crawls/{id}",
    access: "viewer",
    tag: "crawls",
    summary: "A crawl's progress and errors",
    description: "Its progress, and its URLs filtered by result: by default the failed ones, each with its last error.",
    request: { params: CrawlIdParams, query: CrawlQuery },
    ok: { status: 200, description: "The crawl.", schema: CrawlDetail },
    errors: { 404: "No such crawl." },
  },
  {
    method: "get",
    path: "/pages/{id}/raw",
    access: "viewer",
    tag: "documents",
    summary: "A raw page: its HTML and fetch details",
    description: "The latest download of one URL. A document's `pageId` points here.",
    request: { params: PageIdParams },
    ok: { status: 200, description: "The page.", schema: RawPage },
    errors: { 404: "No such page." },
  },
  {
    method: "get",
    path: "/documents",
    access: "viewer",
    tag: "documents",
    summary: "Cleaned documents, filterable and paged",
    description:
      "Each document at its latest version, in (site, document key) order. **Keyset paging:** pass the `nextAfter` of one page as `after` to get the next; `nextAfter` is null on the last page.",
    request: { query: DocumentsQuery },
    ok: { status: 200, description: "One page of documents.", schema: DocumentList },
  },
  {
    method: "get",
    path: "/documents/{id}",
    access: "viewer",
    tag: "documents",
    summary: "A document: cleaned content, source URL",
    description: "Its latest version (or `?version=`) with its blocks in page order and its links.",
    request: { params: DocumentIdParams, query: DocumentQuery },
    ok: { status: 200, description: "The document.", schema: DocumentDetail },
    errors: { 404: "No such document, or no such version." },
  },
  {
    method: "get",
    path: "/documents/{id}/versions",
    access: "viewer",
    tag: "documents",
    summary: "A document's version history",
    request: { params: DocumentIdParams },
    ok: { status: 200, description: "Every version, newest first.", schema: VersionList },
    errors: { 404: "No such document." },
  },
  {
    method: "get",
    path: "/search",
    access: "viewer",
    tag: "search",
    summary: "Keyword search with highlighted snippets",
    description:
      "Postgres full-text search (a GIN index, English word rules) over each document's latest version; removed documents are left out. **Page-number paging:** `page` from 1; results are sorted by how well they match.",
    request: { query: SearchQuery },
    ok: { status: 200, description: "One page of matches.", schema: SearchResult },
  },
  {
    method: "get",
    path: "/search/hybrid",
    access: "viewer",
    tag: "questions (Phase 2)",
    summary: "Hybrid search: keyword plus vector results, with scores",
    description:
      "The question's embedding is a model call, so the search runs as a queued job on a worker and this request waits for it. Vector search (pgvector) and keyword search (Postgres full text) over the current chunks, merged by reciprocal rank fusion; each result shows its place in both lists.",
    request: { query: HybridQuery },
    ok: { status: 200, description: "The fused results, best first.", schema: HybridResult },
    errors: { 502: "The model job failed (its reason is in the message).", 504: "No worker answered in time." },
  },
  {
    method: "post",
    path: "/ask",
    access: "viewer",
    tag: "questions (Phase 2)",
    summary: "Ask a question: a cited answer, or a refusal",
    description:
      "Runs as a queued job on a worker (the request waits). **mode** `rag`: hybrid retrieval, then the model answers from the chunks only, citing each claim [n]. **mode** `graph`: the knowledge graph first (the question's entities, a 2-hop traversal and the prerequisite chain), then the model answers from the facts and the chunks behind them; the answer also returns the subgraph it used. Citations to chunks that weren't given are removed; no source, no answer.",
    request: { body: { content: json(AskBody), required: true } },
    ok: { status: 200, description: "The answer with its numbered citations (URL and snippet).", schema: AskResult },
    errors: { 502: "The model job failed (its reason is in the message).", 504: "No worker answered in time." },
  },
  {
    method: "get",
    path: "/graph/nodes",
    access: "viewer",
    tag: "graph (Phase 2)",
    summary: "Find nodes of the knowledge graph",
    description: "By name, alias or course code (spaces and case ignored); exact names first.",
    request: { query: GraphNodesQuery },
    ok: { status: 200, description: "Matching nodes with their edge counts.", schema: GraphNodeList },
  },
  {
    method: "get",
    path: "/graph/nodes/{id}/neighbors",
    access: "viewer",
    tag: "graph (Phase 2)",
    summary: "The subgraph around a node",
    description: "A WITH RECURSIVE walk of `depth` hops (departments and topics are reached but not crossed), at most 150 edges, each with every source URL that supports it. With view=bracket: prerequisites walked downwards and the courses the node unlocks walked upwards along REQUIRES only (never turning round), plus the node's other edges at one hop, at most 600 edges.",
    request: { params: NodeIdParams, query: NeighborsQuery },
    ok: { status: 200, description: "The nodes and edges.", schema: SubgraphBody },
    errors: { 404: "No such node." },
  },
  {
    method: "get",
    path: "/dlq",
    access: "admin",
    tag: "dead-letter queue",
    summary: "Failed jobs",
    description: "Jobs that ran out of attempts or failed in a way not worth retrying, with their URL, last error and attempt count.",
    request: { query: DlqQuery },
    ok: { status: 200, description: "The dead letters, newest first.", schema: DeadLetterList },
  },
  {
    method: "post",
    path: "/dlq/{id}/retry",
    access: "admin",
    tag: "dead-letter queue",
    summary: "Retry a failed job",
    description: "Sends it back to the queue with a fresh set of attempts.",
    request: { params: JobIdParams },
    ok: { status: 200, description: "Back in the queue.", schema: RetryResult },
    errors: { 404: "No such job.", 409: "The job isn't in the dead-letter queue (it is waiting, running or done)." },
  },
];

const ROLE_TEXT: Record<Access, string> = {
  public: "**Public**: no token needed.",
  viewer: "**Role: viewer** (an admin can too).",
  admin: "**Role: admin.** A viewer gets 403.",
};

export function buildOpenApiDocument() {
  const registry = new OpenAPIRegistry();
  const cookieAuth = registry.registerComponent("securitySchemes", "cookieAuth", {
    type: "apiKey",
    in: "cookie",
    name: TOKEN_COOKIE,
    description: "Set by POST /auth/login (HttpOnly). In Swagger, calling login first is enough: the browser sends the cookie.",
  });
  const bearerAuth = registry.registerComponent("securitySchemes", "bearerAuth", {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
    description: "The `token` returned by POST /auth/login.",
  });
  const error = (description: string) => ({ description, content: json(ErrorBody) });

  for (const endpoint of ENDPOINTS) {
    const responses: RouteConfig["responses"] = {
      [endpoint.ok.status]: { description: endpoint.ok.description, ...(endpoint.ok.schema ? { content: json(endpoint.ok.schema) } : {}) },
    };
    if (endpoint.request) responses[400] = error("Invalid input: `issues` names each wrong field.");
    if (endpoint.access !== "public") responses[401] = error("No token, or an invalid or expired one.");
    if (endpoint.access === "admin") responses[403] = error("Signed in as a viewer: this needs the admin role.");
    for (const [status, answer] of Object.entries(endpoint.errors ?? {})) {
      responses[status] = typeof answer === "string" ? error(answer) : { description: answer.description, content: json(answer.schema) };
    }
    registry.registerPath({
      method: endpoint.method,
      path: endpoint.path,
      tags: [endpoint.tag],
      summary: endpoint.summary,
      description: [ROLE_TEXT[endpoint.access], endpoint.description].filter(Boolean).join("\n\n"),
      security: endpoint.access === "public" ? [] : [{ [cookieAuth.name]: [] }, { [bearerAuth.name]: [] }],
      "x-role": endpoint.access,
      ...(endpoint.request ? { request: endpoint.request } : {}),
      responses,
    });
  }

  return new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: "3.0.3",
    info: {
      title: "Course crawler API",
      version: "0.1.0",
      description: [
        "The crawler's data and controls: crawls, cleaned documents and their versions, full-text search, the dead-letter queue.",
        `**Signing in:** POST /auth/login with an account's username and password. The answer sets an HttpOnly cookie (the browser, and this page, send it by themselves) and also returns the token, for scripts to send as a Bearer token (the Authorize button). Tokens last ${TOKEN_LIFETIME_S / 60} minutes.`,
        "**Roles:** a viewer reads everything; an admin also starts crawls and handles failed jobs. No token: 401. A viewer on an admin endpoint: 403.",
        "**Paging:** GET /documents continues after the last document seen (`after`, keyset); GET /search uses page numbers (`page`), since its order is a match score.",
      ].join("\n\n"),
    },
    servers: [{ url: "/" }],
  });
}
