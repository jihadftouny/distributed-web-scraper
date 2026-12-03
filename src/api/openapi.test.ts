import { describe, expect, it } from "vitest";

import { buildOpenApiDocument } from "./openapi.js";

type Operation = {
  "x-role": string;
  security?: Array<Record<string, string[]>>;
  parameters?: Array<{ name: string; in: string }>;
  responses: Record<string, unknown>;
};

const doc = buildOpenApiDocument();
const operations = Object.entries(doc.paths).flatMap(([path, item]) =>
  (["get", "post"] as const).filter((method) => item[method]).map((method) => ({ key: `${method.toUpperCase()} ${path}`, op: item[method] as unknown as Operation })),
);
const operation = (key: string): Operation => operations.find((entry) => entry.key === key)!.op;

describe("the OpenAPI document (served at /openapi.json, shown at /docs)", () => {
  it("declares both ways to send the token: the cookie and a Bearer token", () => {
    expect(doc.components?.securitySchemes).toMatchObject({
      cookieAuth: { type: "apiKey", in: "cookie", name: "token" },
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    });
  });

  it("every endpoint names its role; only /health and login are open; admin endpoints document 403", () => {
    for (const { key, op } of operations) {
      expect(["public", "viewer", "admin"], key).toContain(op["x-role"]);
      if (op["x-role"] === "public") {
        expect(op.security, key).toEqual([]); // (login's own 401 is a wrong password, not a missing token)
      } else {
        expect(op.security, key).toEqual([{ cookieAuth: [] }, { bearerAuth: [] }]);
        expect(op.responses, key).toHaveProperty("401");
      }
      expect(Object.keys(op.responses).includes("403"), key).toBe(op["x-role"] === "admin");
    }
    expect(operations.filter(({ op }) => op["x-role"] === "public").map(({ key }) => key).sort()).toEqual(["GET /health", "POST /auth/login"]);
  });

  it("documents both paging styles (ADR-014): keyset on the documents list, page numbers on search", () => {
    const names = (key: string) => (operation(key).parameters ?? []).filter((p) => p.in === "query").map((p) => p.name);
    expect(names("GET /documents")).toEqual(expect.arrayContaining(["after", "limit", "site", "removed"]));
    expect(names("GET /documents")).not.toContain("page");
    expect(names("GET /search")).toEqual(expect.arrayContaining(["q", "page", "limit", "site"]));
    expect(names("GET /search")).not.toContain("after");
  });

  it("documents the crawl mode (ADR-018): incremental or full, incremental by default, and shown on every crawl", () => {
    const schemas = (doc.components?.schemas ?? {}) as Record<string, { properties?: Record<string, { enum?: string[]; default?: string }>; required?: string[] }>;
    expect(schemas.StartCrawl?.properties?.mode).toMatchObject({ enum: ["incremental", "full"], default: "incremental" });
    expect(schemas.StartCrawl?.required ?? []).not.toContain("mode");
    expect(schemas.Crawl?.properties?.mode).toMatchObject({ enum: ["incremental", "full"] });
    expect(schemas.Crawl?.required).toContain("mode");
  });

  it("reuses the schemas as named components (one definition each)", () => {
    expect(Object.keys(doc.components?.schemas ?? {})).toEqual(
      expect.arrayContaining(["DocumentSummary", "DocumentDetail", "SearchResult", "Crawl", "CrawlDetail", "DeadLetter", "Health", "Error", "User"]),
    );
  });
});
