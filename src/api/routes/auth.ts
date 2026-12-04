import { Router } from "express";
import type { z } from "zod";

import { createLogger } from "../../shared/logger.js";
import type { ApiDeps } from "../app.js";
import { authenticate, signToken, TOKEN_COOKIE, tokenCookie } from "../auth.js";
import { HttpError, parseInput } from "../http.js";
import { LoginBody, type LoginResult } from "../schemas.js";

const log = createLogger("auth");

/** POST /auth/login (public), GET /auth/me, POST /auth/logout (ADR-013, ADR-016). */
export function authRoutes(deps: Pick<ApiDeps, "accounts" | "jwtSecret" | "cookieSecure">): Router {
  const router = Router();
  const signedIn = authenticate(deps.jwtSecret);

  router.post("/auth/login", async (req, res) => {
    const { username, password } = parseInput(LoginBody, req.body, "body");
    const account = await deps.accounts.check(username, password);
    if (!account) {
      // One answer for an unknown username and a wrong password: no hint which one it was.
      log.warn("login refused: wrong username or password", { username });
      throw new HttpError(401, "wrong username or password");
    }
    const { token, user } = signToken(account, deps.jwtSecret);
    res.cookie(TOKEN_COOKIE, token, tokenCookie(deps.cookieSecure));
    log.info("signed in", { username: user.username, role: user.role, expiresAt: user.expiresAt });
    res.json({ token, user } satisfies z.infer<typeof LoginResult>);
  });

  router.get("/auth/me", signedIn, (req, res) => {
    res.json(req.user);
  });

  router.post("/auth/logout", signedIn, (req, res) => {
    // The same options as when it was set, or the browser keeps it. (Express drops the max age when clearing.)
    res.clearCookie(TOKEN_COOKIE, tokenCookie(deps.cookieSecure));
    log.info("signed out", { username: req.user!.username });
    res.status(204).end();
  });

  return router;
}
