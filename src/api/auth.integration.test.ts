import type { Express } from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTestApi, PASSWORDS, TEST_SECRET, type TestApi } from "../../test/support/api.js";
import { postgresAvailable, redisAvailable } from "../../test/support/services.js";
import { signToken, TOKEN_LIFETIME_S } from "./auth.js";
import { buildOpenApiDocument, type Access } from "./openapi.js";

/**
 * Logins and roles over HTTP (ADR-013, ADR-016), against the real app on
 * real Postgres and Redis. The last two tests read the OpenAPI document and
 * check every endpoint answers as its documented role says.
 */
const available = (await redisAvailable()) && (await postgresAvailable());
let api: TestApi;

beforeAll(async () => {
  if (available) api = await createTestApi();
});

afterAll(async () => {
  await api?.close();
});

const login = (username: string, password: string) => request(api.app).post("/auth/login").send({ username, password });

describe.skipIf(!available)("logins (ADR-013, ADR-016)", () => {
  it("the right password: a token for an hour, also set in an HttpOnly, SameSite=Strict cookie", async () => {
    const res = await login("admin", PASSWORDS.admin);
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ username: "admin", role: "admin" });
    expect(jwt.decode(res.body.token)).toMatchObject({ sub: "admin", role: "admin" });

    const cookie = String(res.headers["set-cookie"]?.[0]);
    expect(cookie.startsWith(`token=${res.body.token};`)).toBe(true);
    expect(cookie).toMatch(/; HttpOnly/);
    expect(cookie).toMatch(/; SameSite=Strict/);
    expect(cookie).toMatch(new RegExp(`; Max-Age=${TOKEN_LIFETIME_S};`));
    expect(cookie).toMatch(/; Path=\//);
    expect(cookie).not.toMatch(/Secure/); // plain http://localhost by default (COOKIE_SECURE)
  });

  it("a wrong password and an unknown username get the same 401, and no cookie", async () => {
    const wrong = await login("admin", PASSWORDS.viewer);
    const unknown = await login("root", PASSWORDS.admin);
    for (const res of [wrong, unknown]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "wrong username or password" });
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("a body that isn't a login is a 400 naming each field; malformed JSON is a 400 too", async () => {
    const missing = await request(api.app).post("/auth/login").send({ username: "admin" });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: "invalid body", issues: [{ path: "password", message: "Required" }] });

    const malformed = await request(api.app).post("/auth/login").set("Content-Type", "application/json").send('{"username": ');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toEqual({ error: "the body is not valid JSON" });
  });

  it("the browser: after login the cookie alone signs it in; after logout it is signed out", async () => {
    const browser = request.agent(api.app); // keeps cookies, like a browser
    await browser.post("/auth/login").send({ username: "viewer", password: PASSWORDS.viewer }).expect(200);

    const me = await browser.get("/auth/me").expect(200);
    expect(me.body).toMatchObject({ username: "viewer", role: "viewer" });
    expect(Date.parse(me.body.expiresAt) - Date.now()).toBeGreaterThan((TOKEN_LIFETIME_S - 60) * 1000);

    const out = await browser.post("/auth/logout").expect(204);
    expect(String(out.headers["set-cookie"]?.[0])).toMatch(/^token=; .*Expires=Thu, 01 Jan 1970/);
    await browser.get("/auth/me").expect(401);
  });

  it("scripts and Swagger: the returned token as a Bearer token", async () => {
    const { body } = await login("admin", PASSWORDS.admin);
    const me = await request(api.app).get("/auth/me").auth(body.token, { type: "bearer" }).expect(200);
    expect(me.body).toMatchObject({ username: "admin", role: "admin" });
  });

  it("no token, an expired one, a forged one: 401, saying how to sign in", async () => {
    const none = await request(api.app).get("/documents");
    expect(none.status).toBe(401);
    expect(none.headers["www-authenticate"]).toMatch(/^Bearer/);
    expect(none.body).toEqual({ error: "sign in first (POST /auth/login)" });

    const expired = signToken({ username: "admin", role: "admin" }, TEST_SECRET, Math.floor(Date.now() / 1000) - 2 * TOKEN_LIFETIME_S).token;
    const late = await request(api.app).get("/documents").auth(expired, { type: "bearer" });
    expect(late.status).toBe(401);
    expect(late.body).toEqual({ error: "the session has expired: sign in again" });

    const forged = signToken({ username: "admin", role: "admin" }, "someone-elses-secret-0123456789abc").token;
    const bad = await request(api.app).get("/documents").set("Cookie", `token=${forged}`);
    expect(bad.status).toBe(401);
    expect(bad.body).toEqual({ error: "invalid token" });
  });
});

describe.skipIf(!available)("every endpoint answers as its documented role says", () => {
  const documented = (): Array<{ method: "get" | "post"; path: string; role: Access }> =>
    Object.entries(buildOpenApiDocument().paths).flatMap(([path, item]) =>
      (["get", "post"] as const).filter((method) => item[method]).map((method) => ({ method, path, role: item[method]!["x-role"] as Access })),
    );

  it("public: no token needed. viewer: 401 without a token, a viewer passes. admin: 401 without, 403 for a viewer", async () => {
    const seen: string[] = [];
    for (const { method, path, role } of documented()) {
      // Any id: the guards run before the route reads it.
      const url = path.replace("{id}", "x1");
      const anonymous = await request(api.app)[method](url);
      const asViewer = await request(api.app)[method](url).auth(api.token("viewer"), { type: "bearer" });
      const asAdmin = await request(api.app)[method](url).auth(api.token("admin"), { type: "bearer" });
      if (role === "public") expect(anonymous.status, `${method} ${path}`).not.toBe(401);
      else expect(anonymous.status, `${method} ${path}`).toBe(401);
      if (role === "admin") expect(asViewer.status, `${method} ${path}`).toBe(403);
      else expect([401, 403], `${method} ${path}`).not.toContain(asViewer.status);
      expect([401, 403], `${method} ${path}`).not.toContain(asAdmin.status);
      seen.push(`${method.toUpperCase()} ${path} ${role}`);
    }
    // The brief's Phase 1 table, plus login, me, logout, the crawl list and the site list (ADR-014, ADR-016), plus Phase 2's four.
    expect(seen.sort()).toEqual(
      [
        "GET /health public",
        "POST /auth/login public",
        "GET /auth/me viewer",
        "POST /auth/logout viewer",
        "GET /sites viewer",
        "GET /crawls viewer",
        "POST /crawls admin",
        "GET /crawls/{id} viewer",
        "GET /pages/{id}/raw viewer",
        "GET /documents viewer",
        "GET /documents/{id} viewer",
        "GET /documents/{id}/versions viewer",
        "GET /search viewer",
        "GET /dlq admin",
        "POST /dlq/{id}/retry admin",
        // Phase 2: questions and the graph, viewer and up
        "GET /search/hybrid viewer",
        "POST /ask viewer",
        "GET /graph/nodes viewer",
        "GET /graph/nodes/{id}/neighbors viewer",
      ].sort(),
    );
  });

  it("every route the app answers is documented, and every documented endpoint is a route", () => {
    const fromOpenApi = documented().map(({ method, path }) => `${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ":$1")}`);
    const fromExpress = expressRoutes(api.app).filter((route) => route !== "GET /openapi.json"); // the document itself
    expect(fromExpress.sort()).toEqual(fromOpenApi.sort());
  });

  it("the documentation is open, like /health: the OpenAPI document and Swagger UI", async () => {
    const spec = await request(api.app).get("/openapi.json").expect(200);
    expect(spec.body).toMatchObject({ openapi: "3.0.3", info: { title: "Course crawler API" } });
    const ui = await request(api.app).get("/docs/").expect(200);
    expect(ui.headers["content-type"]).toMatch(/^text\/html/);
    expect(ui.text).toContain("swagger-ui");
  });

  it("an unknown path is a JSON 404", async () => {
    const res = await request(api.app).get("/nope").auth(api.token("admin"), { type: "bearer" });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "no such endpoint: GET /nope" });
  });
});

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
  handle: { stack?: Layer[] };
}

/** "GET /crawls/:id" for every route in the app, its routers included (Express 5 keeps them in app.router.stack). */
function expressRoutes(app: Express): string[] {
  const walk = (stack: Layer[]): string[] =>
    stack.flatMap((layer) => {
      if (layer.route) return Object.keys(layer.route.methods).map((method) => `${method.toUpperCase()} ${layer.route!.path}`);
      return layer.handle.stack ? walk(layer.handle.stack) : [];
    });
  return walk((app as unknown as { router: { stack: Layer[] } }).router.stack);
}
