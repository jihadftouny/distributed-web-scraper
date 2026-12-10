import { Router } from "express";

import { bracket, neighbors } from "../../graph/retrieve.js";
import type { Answer } from "../../rag/answer.js";
import type { ChunkSetting } from "../../rag/chunk.js";
import type { RetrievedChunk } from "../../rag/retrieve.js";
import { createLogger } from "../../shared/logger.js";
import type { ApiDeps } from "../app.js";
import { authenticate } from "../auth.js";
import { HttpError, parseInput } from "../http.js";
import { AskBody, GraphNodesQuery, HybridQuery, NeighborsQuery, NodeIdParams } from "../schemas.js";

const log = createLogger("api-rag");

/**
 * Phase 2's endpoints (the brief, "API and UI additions"), viewer and up:
 *
 *   GET  /search/hybrid?q=        keyword + vector results, with their ranks and scores
 *   POST /ask                     a question in; the cited answer out (mode rag or graph)
 *   GET  /graph/nodes?q=          find a node by name, alias or code (the graph view's search box)
 *   GET  /graph/nodes/:id/neighbors?depth=&view=   the subgraph around a node (view=bracket: the Graph page's left/right prerequisite view)
 *
 * The first two need a model call (the question's embedding, the answer):
 * they run as queued jobs on the workers, never inside the request (the
 * brief), and the request waits for the job (deps.runModelJob). The graph
 * endpoints read Postgres only.
 */

const hit = (c: RetrievedChunk) => ({
  chunkId: c.chunkId,
  site: c.site,
  url: c.url,
  title: c.title,
  headingPath: c.headingPath,
  version: c.version,
  snippet: c.text.slice(0, 300),
  vectorRank: c.vectorRank,
  keywordRank: c.keywordRank,
  score: c.score,
});

export function ragRoutes(deps: Pick<ApiDeps, "pool" | "jwtSecret" | "runModelJob">): Router {
  const router = Router();
  const run = <T>(data: Parameters<NonNullable<ApiDeps["runModelJob"]>>[0]): Promise<T> => {
    if (!deps.runModelJob) throw new HttpError(503, "no model queue is configured for this API");
    return deps.runModelJob(data) as Promise<T>;
  };

  router.get("/search/hybrid", authenticate(deps.jwtSecret), async (req, res) => {
    const { q, site, setting, k } = parseInput(HybridQuery, req.query, "query");
    const results = await run<RetrievedChunk[]>({ kind: "search", question: q, site, setting: setting as ChunkSetting, k });
    res.json({ q, results: results.map(hit) });
  });

  router.post("/ask", authenticate(deps.jwtSecret), async (req, res) => {
    const body = parseInput(AskBody, req.body, "body");
    const answer = await run<Answer>({ kind: "ask", question: body.question, mode: body.mode, site: body.site, setting: body.setting as ChunkSetting, k: body.k });
    log.info("asked", { mode: body.mode, refused: answer.refused, citations: answer.citations.length, costUsd: answer.costUsd.toFixed(6) });
    res.json({ ...answer, mode: answer.mode ?? body.mode, sources: answer.sources.map(hit) });
  });

  router.get("/graph/nodes", authenticate(deps.jwtSecret), async (req, res) => {
    const { q, type, limit } = parseInput(GraphNodesQuery, req.query, "query");
    const squashed = q.replace(/\s+/g, "").toLowerCase();
    const { rows } = await deps.pool.query<{ id: string; type: string; key: string; name: string; props: Record<string, unknown>; edges: number }>(
      `SELECT n.id, n.type, n.key, n.name, n.props,
              (SELECT count(*)::int FROM kg_edge e WHERE e.src_id = n.id OR e.dst_id = n.id) AS edges
         FROM kg_node n
        WHERE ($2::text IS NULL OR n.type = $2)
          AND (replace(lower(n.name), ' ', '') LIKE '%' || $1 || '%'
               OR EXISTS (SELECT 1 FROM kg_alias a WHERE a.node_id = n.id AND replace(lower(a.alias), ' ', '') LIKE '%' || $1 || '%'))
        ORDER BY (replace(lower(n.name), ' ', '') = $1) DESC, length(n.name), n.id
        LIMIT $3`,
      [squashed, type ?? null, limit],
    );
    res.json({ items: rows });
  });

  router.get("/graph/nodes/:id/neighbors", authenticate(deps.jwtSecret), async (req, res) => {
    const { id } = parseInput(NodeIdParams, req.params, "path");
    const { depth, view } = parseInput(NeighborsQuery, req.query, "query");
    const sub = view === "bracket" ? await bracket(deps.pool, id, depth) : await neighbors(deps.pool, id, depth);
    if (!sub) throw new HttpError(404, "no such node");
    res.json(sub);
  });

  return router;
}
