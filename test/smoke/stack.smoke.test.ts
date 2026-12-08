import { beforeAll, describe, expect, it } from "vitest";

import { assertThrowawayStack, stackConfig } from "../stack/config.js";

/**
 * Smoke: is the whole stack alive and wired? Against the throwaway test stack
 * only (the guard below and in global.ts). In order:
 *   1. /health: Postgres, Redis, the queue length and the workers
 *   2. logins: admin and viewer, a wrong password refused
 *   3. /docs and /openapi.json; the UI's page through nginx, /api forwarded
 *   4. a tiny crawl of the local test site (5 pages): done = admitted
 *   5. every endpoint in the OpenAPI document: no token, viewer, admin, each
 *      answering as its documented role says (x-role)
 */
const config = stackConfig();
assertThrowawayStack(config);
const API = config.urls.api;
const UI = config.urls.ui;
const SCHEME = "Bearer";

interface Answer {
  status: number;
  body: unknown;
  headers: Headers;
}

/** One call to the API (or through the UI's /api), logged. A token goes as a Bearer token. */
async function call(method: string, url: string, options: { token?: string; body?: unknown } = {}): Promise<Answer> {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `${SCHEME} ${options.token}`);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const startedAt = Date.now();
  const res = await fetch(url, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // HTML or empty: kept as text
  }
  console.log(`${new Date().toISOString()} INFO  [smoke] call method=${method} url=${url} status=${res.status} ms=${Date.now() - startedAt}${options.token ? " token=yes" : ""}`);
  return { status: res.status, body, headers: res.headers };
}

const tokens = { admin: "", viewer: "" };
const ids = { crawl: "", document: "", page: 0 };

describe("1. health", () => {
  it("GET /health: 200, Postgres and Redis ok, a queue length, at least one worker", async () => {
    const { status, body } = await call("GET", `${API}/health`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "ok", service: "api", checks: { postgres: "ok", redis: "ok" } });
    const queue = (body as { queue: { length: number; workers: { count: number; names: string[] } } }).queue;
    expect(typeof queue.length).toBe("number");
    expect(queue.workers.count).toBeGreaterThanOrEqual(1);
    expect(queue.workers.names).toHaveLength(queue.workers.count);
  });
});

describe("2. logins", () => {
  it("admin signs in: a token and an HttpOnly cookie", async () => {
    const { status, body, headers } = await call("POST", `${API}/auth/login`, { body: { username: "admin", password: config.credentials.adminPassword } });
    expect(status).toBe(200);
    expect(body).toMatchObject({ user: { username: "admin", role: "admin" } });
    expect(headers.get("set-cookie")).toMatch(/HttpOnly/);
    tokens.admin = (body as { token: string }).token;
  });

  it("viewer signs in", async () => {
    const { status, body } = await call("POST", `${API}/auth/login`, { body: { username: "viewer", password: config.credentials.viewerPassword } });
    expect(status).toBe(200);
    expect(body).toMatchObject({ user: { username: "viewer", role: "viewer" } });
    tokens.viewer = (body as { token: string }).token;
  });

  it("a wrong password: 401", async () => {
    const { status } = await call("POST", `${API}/auth/login`, { body: { username: "admin", password: "not-the-password" } });
    expect(status).toBe(401);
  });

  it("the token works as a cookie too (the browser's way)", async () => {
    const res = await fetch(`${API}/auth/me`, { headers: { cookie: `token=${tokens.viewer}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ username: "viewer", role: "viewer" });
  });
});

describe("3. docs and the UI", () => {
  it("GET /docs: the Swagger page; GET /openapi.json: the document", async () => {
    const docs = await call("GET", `${API}/docs/`);
    expect(docs.status).toBe(200);
    expect(String(docs.body)).toMatch(/swagger-ui/i);
    const openapi = await call("GET", `${API}/openapi.json`);
    expect(openapi.status).toBe(200);
    expect(openapi.body).toMatchObject({ openapi: expect.stringMatching(/^3\./), paths: expect.any(Object) });
  });

  it("the UI's page loads through nginx", async () => {
    const page = await call("GET", `${UI}/`);
    expect(page.status).toBe(200);
    expect(String(page.body)).toMatch(/<div id="root">/);
    const deepLink = await call("GET", `${UI}/documents/anything`);
    expect(deepLink.status).toBe(200); // an app route gets index.html, so a reload works
  });

  it("the UI forwards /api/* to the API (/api stripped)", async () => {
    const health = await call("GET", `${UI}/api/health`);
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ service: "api", status: "ok" });
  });
});

describe("4. a tiny crawl of the local test site", () => {
  it("POST /crawls (5 pages): finishes with done = admitted, nothing failed", async () => {
    const started = await call("POST", `${API}/crawls`, { token: tokens.admin, body: { site: "testsite", maxPages: 5, maxDepth: 1 } });
    expect(started.status).toBe(201);
    ids.crawl = (started.body as { crawl: { id: string } }).crawl.id;

    let progress = { admitted: 0, done: 0, failed: 0, finished: false };
    const deadline = Date.now() + 25_000;
    while (!progress.finished && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      const res = await call("GET", `${API}/crawls/${ids.crawl}`, { token: tokens.viewer });
      progress = (res.body as { crawl: { progress: typeof progress } }).crawl.progress;
    }
    console.log(`${new Date().toISOString()} INFO  [smoke] crawl finished crawlId=${ids.crawl} admitted=${progress.admitted} done=${progress.done} failed=${progress.failed}`);
    expect(progress).toMatchObject({ finished: true, admitted: 5, done: 5, failed: 0 });
  });

  it("its pages are documents now, with a raw page each", async () => {
    const list = await call("GET", `${API}/documents?site=testsite&limit=5`, { token: tokens.viewer });
    expect(list.status).toBe(200);
    const items = (list.body as { items: Array<{ id: string }> }).items;
    expect(items.length).toBeGreaterThan(0);
    ids.document = items[0]!.id;
    const doc = await call("GET", `${API}/documents/${ids.document}`, { token: tokens.viewer });
    expect(doc.status).toBe(200);
    ids.page = (doc.body as { pageId: number }).pageId;
    expect(ids.page).toBeGreaterThan(0);
  });
});

type Role = "public" | "viewer" | "admin";
interface Operation {
  key: string;
  method: string;
  path: string;
  role: Role;
  responses: string[];
}

/**
 * What each endpoint is called with: a real id from the crawl above, a query
 * it needs, a body. Two calls are made harmless on purpose: POST /crawls gets
 * an invalid body as admin (400: the role passed, no second crawl starts) and
 * POST /dlq/{id}/retry a job id that doesn't exist (404). An endpoint that
 * appears in the document without a line here fails the run: add it.
 */
const INPUTS: Record<string, () => { path: string; body?: unknown; adminStatus?: number; viewerStatus?: number }> = {
  "GET /health": () => ({ path: "/health" }),
  "POST /auth/login": () => ({ path: "/auth/login", body: {}, adminStatus: 400 }),
  "GET /auth/me": () => ({ path: "/auth/me" }),
  "POST /auth/logout": () => ({ path: "/auth/logout" }),
  "GET /sites": () => ({ path: "/sites" }),
  "GET /crawls": () => ({ path: "/crawls?limit=5" }),
  "POST /crawls": () => ({ path: "/crawls", body: { site: "testsite", maxPages: 0 }, adminStatus: 400 }),
  "GET /crawls/{id}": () => ({ path: `/crawls/${ids.crawl}?result=all` }),
  "GET /pages/{id}/raw": () => ({ path: `/pages/${ids.page}/raw` }),
  "GET /documents": () => ({ path: "/documents?site=testsite&limit=2" }),
  "GET /documents/{id}": () => ({ path: `/documents/${ids.document}` }),
  "GET /documents/{id}/versions": () => ({ path: `/documents/${ids.document}/versions` }),
  "GET /search": () => ({ path: "/search?q=synthetic&site=testsite" }),
  "GET /dlq": () => ({ path: "/dlq" }),
  // Phase 2: the stack's workers run the fake models, so a question is answered (or refused) at no cost.
  "GET /search/hybrid": () => ({ path: "/search/hybrid?q=synthetic&site=testsite&k=3" }),
  "POST /ask": () => ({ path: "/ask", body: { question: "What does the synthetic page say?", mode: "rag", site: "testsite" } }),
  "GET /graph/nodes": () => ({ path: "/graph/nodes?q=cpsc" }),
  // No graph on the stack: a node that doesn't exist is the role check (404 after the token passed).
  "GET /graph/nodes/{id}/neighbors": () => ({ path: "/graph/nodes/999999999/neighbors", viewerStatus: 404, adminStatus: 404 }),
  "POST /dlq/{id}/retry": () => ({ path: "/dlq/smoke-no-such-job/retry", body: {}, adminStatus: 404 }),
};

const openapi = (await (await fetch(`${API}/openapi.json`)).json()) as { paths: Record<string, Record<string, { "x-role": Role; responses: Record<string, unknown> }>> };
const operations: Operation[] = Object.entries(openapi.paths).flatMap(([path, item]) =>
  Object.entries(item).map(([method, op]) => ({ key: `${method.toUpperCase()} ${path}`, method: method.toUpperCase(), path, role: op["x-role"], responses: Object.keys(op.responses) })),
);

describe("5. every endpoint in the OpenAPI document, as its role says", () => {
  beforeAll(() => {
    expect(ids.crawl, "the tiny crawl ran first").not.toBe("");
  });

  it("the document lists the 19 endpoints, each with a role", () => {
    expect(operations.map((op) => op.key).sort()).toEqual(Object.keys(INPUTS).sort());
    for (const op of operations) expect(["public", "viewer", "admin"], op.key).toContain(op.role);
  });

  for (const op of operations) {
    const expectation = op.role === "public" ? "public: no token needed" : op.role === "viewer" ? "no token 401, viewer 2xx, admin 2xx" : "no token 401, viewer 403, admin allowed";
    it(`${op.key} (${op.role}): ${expectation}`, async () => {
      const input = INPUTS[op.key]?.();
      expect(input, `no smoke input for ${op.key}: add one to INPUTS`).toBeDefined();
      const url = `${API}${input!.path}`;
      const success = op.responses.find((code) => code.startsWith("2"));

      const anonymous = await call(op.method, url, { body: input!.body });
      if (op.role === "public") expect(anonymous.status, `${op.key} without a token`).not.toBe(401);
      else expect(anonymous.status, `${op.key} without a token`).toBe(401);

      const viewer = await call(op.method, url, { token: tokens.viewer, body: input!.body });
      if (op.role === "admin") expect(viewer.status, `${op.key} as viewer`).toBe(403);
      else if (op.role === "viewer") expect(String(viewer.status), `${op.key} as viewer`).toBe(String(input!.viewerStatus ?? success));

      const admin = await call(op.method, url, { token: tokens.admin, body: input!.body });
      const expected = String(input!.adminStatus ?? success);
      expect(String(admin.status), `${op.key} as admin`).toBe(expected);
      expect(op.responses, `${op.key}: the admin's answer ${expected} is documented`).toContain(expected);
    });
  }
});
