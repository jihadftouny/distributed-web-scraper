import { Router } from "express";

import type { ApiDeps } from "../app.js";
import { authenticate } from "../auth.js";
import { parseInput } from "../http.js";
import { searchDocuments } from "../queries/search.js";
import { SearchQuery } from "../schemas.js";

/** GET /search: full-text search with highlighted snippets and a site filter (ADR-012). Viewer and up. */
export function searchRoutes(deps: Pick<ApiDeps, "pool" | "jwtSecret">): Router {
  const router = Router();

  router.get("/search", authenticate(deps.jwtSecret), async (req, res) => {
    const { q, site, page, limit } = parseInput(SearchQuery, req.query, "query");
    res.json(await searchDocuments(deps.pool, { q, site, page, limit }));
  });

  return router;
}
