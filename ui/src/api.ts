import { createLogger } from "./logger";
import type {
  AskAnswer,
  AskMode,
  GraphNodeHit,
  Subgraph,
  Crawl,
  CrawlDetail,
  CrawlMode,
  DeadLetter,
  DocumentDetail,
  DocumentList,
  Health,
  RawPage,
  SearchResult,
  Site,
  StartedCrawl,
  UrlResult,
  User,
  VersionList,
} from "./types";

/**
 * The API client: every call the UI makes goes through apiFetch(), which
 * logs it (method, path, status, time) and turns a refusal into an ApiError.
 *
 * - **One address (ADR-017).** Calls go to /api/...: the ui container's nginx
 *   (and Vite in development) forwards them to the API with /api stripped.
 *   So the page and the API share an origin: no CORS, and the browser sends
 *   the login cookie with every call by itself.
 * - **The cookie is the login (ADR-016).** It is HttpOnly, so this code never
 *   sees the token: login's answer carries one too (for scripts), and the UI
 *   ignores it.
 * - **Any 401 ends the session.** Tokens last an hour with no refresh, so a
 *   401 means it ran out (or was never there): apiFetch tells AuthProvider,
 *   which forgets the user, and the login page shows.
 */

const log = createLogger("api");

export const API_BASE = "/api";

/** A call the API refused (4xx, 5xx), or one that got no answer (status 0). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The text to show for any error a call threw. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---- the 401 handler (set by AuthProvider) --------------------------------------

let onUnauthorized: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

// ---- apiFetch -------------------------------------------------------------------

export interface CallOptions {
  method?: "GET" | "POST";
  /** Sent as JSON. */
  body?: unknown;
  /** Aborts the call: an effect's cleanup passes its AbortController's signal. */
  signal?: AbortSignal;
  /** Statuses besides 2xx whose body is still the answer (GET /health answers 503 with its body when degraded). */
  okStatuses?: number[];
  /** false: a 401 is this call's own answer (a wrong password; "not signed in" on load), not the end of a session. */
  signOutOn401?: boolean;
}

export async function apiFetch<T>(path: string, options: CallOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const startedAt = Date.now();
  let res: Response;
  let body: unknown;
  try {
    res = await fetch(API_BASE + path, {
      method,
      // The default, spelled out: the login cookie goes with every call to our own address.
      credentials: "same-origin",
      headers: options.body === undefined ? undefined : { "Content-Type": "application/json" },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
    body = res.status === 204 ? null : await res.json().catch(() => null);
  } catch (error) {
    if (options.signal?.aborted) {
      // Not a failure: the component that asked has gone (or asked again).
      log.debug("request cancelled", { method, path });
      throw error;
    }
    log.error("request failed: no answer", { method, path, error });
    throw new ApiError(0, "The API didn't answer (is it running?)");
  }

  const ms = Date.now() - startedAt;
  if (res.ok || options.okStatuses?.includes(res.status)) {
    log.info("request", { method, path, status: res.status, ms });
    return body as T;
  }

  const message = errorText(body, res.status);
  if (res.status >= 500) log.error("request failed", { method, path, status: res.status, ms, error: message });
  else log.warn("request refused", { method, path, status: res.status, ms, error: message });
  if (res.status === 401 && options.signOutOn401 !== false) onUnauthorized?.();
  throw new ApiError(res.status, message);
}

/** The API's error body ({error, issues?}) as one line: "invalid body: maxPages: Number must be greater than or equal to 1". */
export function errorText(body: unknown, status: number): string {
  const answer = body as { error?: unknown; issues?: Array<{ path: string; message: string }> } | null;
  if (typeof answer?.error !== "string") return `HTTP ${status}`;
  const issues = answer.issues?.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
  return issues ? `${answer.error}: ${issues}` : answer.error;
}

/** "?site=aub&limit=1" from the values that are set (undefined and "" are left out). */
export function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

// ---- the endpoints the UI calls (the table in docs/usage.md) ----------------------------------

/** How many of a crawl's URLs a dashboard row lists. */
export const CRAWL_URLS_SHOWN = 50;
export const DOCUMENTS_PER_PAGE = 20;
export const SEARCH_PER_PAGE = 10;

export const api = {
  // auth (ADR-013, ADR-016)
  me: (signal?: AbortSignal) => apiFetch<User>("/auth/me", { signal, signOutOn401: false }),
  login: (username: string, password: string) =>
    apiFetch<{ user: User }>("/auth/login", { method: "POST", body: { username, password }, signOutOn401: false }),
  logout: () => apiFetch<null>("/auth/logout", { method: "POST" }),

  // the dashboard (ADR-015)
  health: (signal?: AbortSignal) => apiFetch<Health>("/health", { signal, okStatuses: [503] }),
  sites: (signal?: AbortSignal) => apiFetch<{ items: Site[] }>("/sites", { signal }),
  latestCrawl: async (siteId: string, signal?: AbortSignal): Promise<Crawl | null> => {
    const { items } = await apiFetch<{ items: Crawl[] }>(`/crawls${query({ site: siteId, limit: 1 })}`, { signal });
    return items[0] ?? null;
  },
  crawl: (crawlId: string, result: UrlResult, signal?: AbortSignal) =>
    apiFetch<CrawlDetail>(`/crawls/${encodeURIComponent(crawlId)}${query({ result, limit: CRAWL_URLS_SHOWN })}`, { signal }),
  startCrawl: (body: { site: string; maxPages: number; maxDepth: number; mode: CrawlMode }) => apiFetch<StartedCrawl>("/crawls", { method: "POST", body }),
  deadLetters: (signal?: AbortSignal) => apiFetch<{ items: DeadLetter[] }>("/dlq", { signal }),
  retryDeadLetter: (jobId: string) => apiFetch<{ retried: DeadLetter }>(`/dlq/${encodeURIComponent(jobId)}/retry`, { method: "POST" }),

  // documents and versions (keyset paging, ADR-014)
  documents: (filter: { site?: string; after?: string }, signal?: AbortSignal) =>
    apiFetch<DocumentList>(`/documents${query({ ...filter, limit: DOCUMENTS_PER_PAGE })}`, { signal }),
  document: (id: string, version: number | undefined, signal?: AbortSignal) =>
    apiFetch<DocumentDetail>(`/documents/${encodeURIComponent(id)}${query({ version })}`, { signal }),
  versions: (id: string, signal?: AbortSignal) => apiFetch<VersionList>(`/documents/${encodeURIComponent(id)}/versions`, { signal }),
  rawPage: (pageId: number, signal?: AbortSignal) => apiFetch<RawPage>(`/pages/${pageId}/raw`, { signal }),

  // search (page numbers, ADR-012, ADR-014)
  search: (params: { q: string; site?: string; page: number }, signal?: AbortSignal) =>
    apiFetch<SearchResult>(`/search${query({ ...params, limit: SEARCH_PER_PAGE })}`, { signal }),

  // Phase 2: questions (answered by a worker; the call waits) and the knowledge graph
  ask: (body: { question: string; mode: AskMode; site?: string }) => apiFetch<AskAnswer>("/ask", { method: "POST", body }),
  graphNodes: (q: string, signal?: AbortSignal) => apiFetch<{ items: GraphNodeHit[] }>(`/graph/nodes${query({ q, limit: 15 })}`, { signal }),
  neighbors: (id: string, depth: number, signal?: AbortSignal, view: "around" | "bracket" = "around") => apiFetch<Subgraph>(`/graph/nodes/${encodeURIComponent(id)}/neighbors${query({ depth, view })}`, { signal }),
};
