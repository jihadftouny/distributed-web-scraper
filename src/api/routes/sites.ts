import { Router } from "express";
import type { z } from "zod";

import { SITES } from "../../crawler/sites/index.js";
import type { ApiDeps } from "../app.js";
import { authenticate } from "../auth.js";
import type { SiteList } from "../schemas.js";

/**
 * GET /sites: the sites the crawler knows (src/crawler/sites/), for the UI's
 * dashboard rows and start-crawl form (ADR-014: the brief's paths, plus what
 * the UI needs). Only the id, name and render mode: the rest of a site's
 * settings (scope, selectors) stays in the code. Viewer and up.
 */
export function siteRoutes(deps: Pick<ApiDeps, "jwtSecret">): Router {
  const router = Router();

  router.get("/sites", authenticate(deps.jwtSecret), (_req, res) => {
    const items = Object.values(SITES).map((site) => ({ id: site.id, name: site.name, render: site.render }));
    res.json({ items } satisfies z.infer<typeof SiteList>);
  });

  return router;
}
