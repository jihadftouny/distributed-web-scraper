import type { ErrorRequestHandler, RequestHandler } from "express";
import type { z } from "zod";

import { createLogger } from "../shared/logger.js";

const log = createLogger("http");

/** An answer the client caused (4xx), thrown from any route or middleware; errorHandler() turns it into JSON. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly issues?: Array<{ path: string; message: string }>,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/**
 * Checks one part of a request against its Zod schema: the parsed value
 * (defaults filled in, numbers turned from text into numbers), or a 400 that
 * names each wrong field. Every route reads its input through this.
 */
export function parseInput<T extends z.ZodTypeAny>(schema: T, value: unknown, part: "body" | "query" | "path"): z.output<T> {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => ({ path: issue.path.join(".") || part, message: issue.message }));
  log.debug("input refused", { part, issues });
  throw new HttpError(400, `invalid ${part}`, issues);
}

/**
 * One line per request once its answer is sent: method, path, status, time
 * and who asked. 5xx is an error, 4xx a warning. Bodies are never logged
 * (the login body holds a password).
 */
export function requestLog(): RequestHandler {
  return (req, res, next) => {
    const startedAt = Date.now();
    res.on("finish", () => {
      const fields = {
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        ms: Date.now() - startedAt,
        ...(req.user ? { user: req.user.username } : {}),
      };
      if (res.statusCode >= 500) log.error("request", fields);
      else if (res.statusCode >= 400) log.warn("request", fields);
      else log.info("request", fields);
    });
    next();
  };
}

/** Any path no route answers: JSON, like every other answer. */
export function notFound(): RequestHandler {
  return (req) => {
    throw new HttpError(404, `no such endpoint: ${req.method} ${req.path}`);
  };
}

/**
 * The last middleware: every error thrown in a route ends here (Express 5
 * also catches a rejected promise from an async route).
 * - HttpError: its status and message.
 * - Express's own body parser errors (malformed JSON, a body too large):
 *   their 4xx status, a short message.
 * - Anything else is a bug or a broken dependency: logged with its stack,
 *   answered 500 with no detail (the details stay in the log).
 */
export function errorHandler(): ErrorRequestHandler {
  return (error: unknown, req, res, next) => {
    // The answer has started already: only Express can end it (it closes the connection).
    if (res.headersSent) return next(error);

    if (error instanceof HttpError) {
      if (error.status === 401) res.set("WWW-Authenticate", 'Bearer realm="api"');
      res.status(error.status).json({ error: error.message, ...(error.issues ? { issues: error.issues } : {}) });
      return;
    }
    const parserError = error as { status?: unknown; type?: unknown };
    if (typeof parserError.status === "number" && parserError.status >= 400 && parserError.status < 500) {
      const message = parserError.type === "entity.parse.failed" ? "the body is not valid JSON" : `bad request (${String(parserError.type ?? "unknown")})`;
      log.warn("request body refused", { method: req.method, path: req.originalUrl, status: parserError.status, type: parserError.type });
      res.status(parserError.status).json({ error: message });
      return;
    }
    log.error("unexpected error", { method: req.method, path: req.originalUrl, error, stack: error instanceof Error ? error.stack : undefined });
    res.status(500).json({ error: "internal error (the API's log has the details)" });
  };
}
