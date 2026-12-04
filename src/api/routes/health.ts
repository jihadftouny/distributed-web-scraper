import { Router } from "express";

import { queueStatus } from "../../queue/queueStatus.js";
import { createLogger } from "../../shared/logger.js";
import type { ApiDeps } from "../app.js";
import type { Health } from "../schemas.js";

const log = createLogger("health");

/** A check that hangs (a database that stopped answering) counts as down after this long. */
const CHECK_TIMEOUT_MS = 2_000;

/** GET /health (public): Postgres and Redis reachable, queue length and active workers. */
export function healthRoutes(deps: Pick<ApiDeps, "pool" | "redis" | "queue">): Router {
  const router = Router();

  router.get("/health", async (_req, res) => {
    const [postgres, redis, queue] = await Promise.all([
      probe("postgres", () => deps.pool.query("SELECT 1")),
      probe("redis", () => deps.redis.ping()),
      probe("queue", () => queueStatus(deps.queue)),
    ]);
    const body: Health = {
      status: postgres !== null && redis !== null ? "ok" : "degraded",
      service: "api",
      time: new Date().toISOString(),
      checks: { postgres: postgres === null ? "down" : "ok", redis: redis === null ? "down" : "ok" },
      queue,
    };
    res.status(body.status === "ok" ? 200 : 503).json(body);
  });

  return router;
}

/** Runs one check; its result, or null (logged) if it failed or took longer than CHECK_TIMEOUT_MS. */
async function probe<T>(name: string, check: () => Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${CHECK_TIMEOUT_MS} ms`)), CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([check(), timeout]);
  } catch (error) {
    log.warn("check failed", { check: name, error });
    return null;
  } finally {
    clearTimeout(timer);
  }
}
