import { Router } from "express";

import { listDeadLetters, retryDeadLetter } from "../../queue/deadLetters.js";
import { createLogger } from "../../shared/logger.js";
import type { ApiDeps } from "../app.js";
import { authenticate, requireRole } from "../auth.js";
import { HttpError, parseInput } from "../http.js";
import { DlqQuery, JobIdParams } from "../schemas.js";

const log = createLogger("dlq-api");

/**
 * The dead-letter queue (ADR-006): the same two functions as `npm run dlq`.
 * Admin only: a viewer gets 403.
 */
export function dlqRoutes(deps: Pick<ApiDeps, "redis" | "queue" | "jwtSecret">): Router {
  const router = Router();
  const signedIn = authenticate(deps.jwtSecret);

  router.get("/dlq", signedIn, requireRole("admin"), async (req, res) => {
    const { crawlId } = parseInput(DlqQuery, req.query, "query");
    res.json({ items: await listDeadLetters(deps.queue, crawlId) });
  });

  router.post("/dlq/:id/retry", signedIn, requireRole("admin"), async (req, res) => {
    const { id } = parseInput(JobIdParams, req.params, "path");
    const result = await retryDeadLetter(deps.queue, deps.redis, id);
    if (result.outcome === "not-found") throw new HttpError(404, `no job ${id}`);
    if (result.outcome === "not-failed") throw new HttpError(409, `job ${id} isn't in the dead-letter queue (it is ${result.state})`);
    log.info("dead letter retried", { by: req.user!.username, jobId: id, url: result.letter.url });
    res.json({ retried: result.letter });
  });

  return router;
}
