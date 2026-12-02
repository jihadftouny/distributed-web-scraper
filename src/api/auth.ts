import bcrypt from "bcryptjs";
import type { CookieOptions, RequestHandler } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";

import { createLogger } from "../shared/logger.js";
import { HttpError } from "./http.js";
import type { User } from "./schemas.js";

const log = createLogger("auth");

/**
 * Logins and roles (ADR-013, ADR-016).
 *
 * - Two accounts, admin and viewer, made at start-up from the settings; only
 *   their bcrypt hashes are kept. No users table: two fixed roles.
 * - Login hands out a JWT signed with JWT_SECRET, holding the username and
 *   the role, valid for an hour. The role is read from the token on every
 *   request, never from a database.
 * - The token travels in an HttpOnly, SameSite cookie (the browser; page
 *   scripts can't read it) or as a Bearer token in the request header
 *   (Swagger, scripts).
 * - authenticate(): no token, or a bad or expired one, is a 401.
 *   requireRole("admin"): a viewer gets 403 Forbidden.
 */

export type Role = User["role"];
/** Who sent the request, from their token. */
export type AuthenticatedUser = User;

/** ADR-013: an hour, so a role change shows soon. The cookie lives exactly as long. */
export const TOKEN_LIFETIME_S = 60 * 60;
export const TOKEN_COOKIE = "token";
/** bcrypt's work factor: each check takes tens of milliseconds, which makes guessing passwords slow. */
const BCRYPT_ROUNDS = 10;

declare module "express-serve-static-core" {
  interface Request {
    /** Set by authenticate(). */
    user?: AuthenticatedUser;
  }
}

// ---- the two accounts ------------------------------------------------------------

export interface AccountSettings {
  username: string;
  password: string;
  role: Role;
}

export interface Accounts {
  /** The account's user if the password is right; null otherwise (unknown name or wrong password alike). */
  check(username: string, password: string): Promise<{ username: string; role: Role } | null>;
}

export async function createAccounts(settings: AccountSettings[], rounds = BCRYPT_ROUNDS): Promise<Accounts> {
  const byName = new Map<string, { role: Role; passwordHash: string }>();
  for (const account of settings) {
    byName.set(account.username, { role: account.role, passwordHash: await bcrypt.hash(account.password, rounds) });
    log.info("account ready", { username: account.username, role: account.role });
  }
  // An unknown username is still checked against a hash, so it takes as long
  // as a wrong password: the timing doesn't tell which of the two was wrong.
  const decoy = await bcrypt.hash("no account has this password", rounds);
  return {
    async check(username, password) {
      const account = byName.get(username);
      const matches = await bcrypt.compare(password, account?.passwordHash ?? decoy);
      return account && matches ? { username, role: account.role } : null;
    },
  };
}

// ---- tokens ---------------------------------------------------------------------

const tokenClaims = z.object({ sub: z.string().min(1), role: z.enum(["admin", "viewer"]), exp: z.number().int() });

/** A signed token for this user, valid TOKEN_LIFETIME_S from `nowS` (seconds since the epoch). */
export function signToken(user: { username: string; role: Role }, secret: string, nowS = Math.floor(Date.now() / 1000)): { token: string; user: AuthenticatedUser } {
  const exp = nowS + TOKEN_LIFETIME_S;
  const token = jwt.sign({ sub: user.username, role: user.role, iat: nowS, exp }, secret, { algorithm: "HS256" });
  return { token, user: { ...user, expiresAt: new Date(exp * 1000).toISOString() } };
}

export type TokenCheck = { ok: true; user: AuthenticatedUser } | { ok: false; reason: "expired" | "invalid" };

/**
 * Checks the signature (HS256 only: a token can't pick a weaker algorithm),
 * the expiry, and that the claims are ours.
 */
export function verifyToken(token: string, secret: string): TokenCheck {
  let payload: unknown;
  try {
    payload = jwt.verify(token, secret, { algorithms: ["HS256"] });
  } catch (error) {
    return { ok: false, reason: error instanceof jwt.TokenExpiredError ? "expired" : "invalid" };
  }
  const claims = tokenClaims.safeParse(payload);
  if (!claims.success) return { ok: false, reason: "invalid" };
  return { ok: true, user: { username: claims.data.sub, role: claims.data.role, expiresAt: new Date(claims.data.exp * 1000).toISOString() } };
}

/**
 * Where the request's token is. A Bearer token in the header wins (it was
 * sent on purpose, by a script or Swagger); otherwise the cookie (the browser).
 */
export function findToken(headerValue: string | undefined, cookies: Record<string, unknown> | undefined): { token: string; from: "header" | "cookie" } | null {
  const bearer = headerValue?.match(/^Bearer\s+(\S+)\s*$/i);
  if (bearer) return { token: bearer[1]!, from: "header" };
  const cookie = cookies?.[TOKEN_COOKIE];
  if (typeof cookie === "string" && cookie !== "") return { token: cookie, from: "cookie" };
  return null;
}

/** The login cookie: HttpOnly (page scripts can't read it), SameSite=Strict (other sites' pages can't send it), an hour. */
export function tokenCookie(secure: boolean): CookieOptions {
  return { httpOnly: true, sameSite: "strict", secure, path: "/", maxAge: TOKEN_LIFETIME_S * 1000 };
}

// ---- middleware -----------------------------------------------------------------

/** Every route but /health, the docs and login runs this first: no valid token, 401. */
export function authenticate(secret: string): RequestHandler {
  return (req, _res, next) => {
    const found = findToken(req.headers.authorization, req.cookies as Record<string, unknown> | undefined);
    if (!found) {
      log.info("refused: no token", { method: req.method, path: req.path });
      throw new HttpError(401, "sign in first (POST /auth/login)");
    }
    const check = verifyToken(found.token, secret);
    if (!check.ok) {
      if (check.reason === "expired") log.info("refused: token expired", { path: req.path, from: found.from });
      else log.warn("refused: invalid token", { path: req.path, from: found.from });
      throw new HttpError(401, check.reason === "expired" ? "the session has expired: sign in again" : "invalid token");
    }
    req.user = check.user;
    log.debug("authenticated", { user: check.user.username, role: check.user.role, from: found.from });
    next();
  };
}

/** An admin can do everything a viewer can (ADR-013): roles are ranked, not listed. */
const ROLE_RANK: Record<Role, number> = { viewer: 1, admin: 2 };

/** After authenticate(): a user below `role` gets 403 Forbidden (4xx: the client asked for what it can't have, ADR-013). */
export function requireRole(role: Role): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) throw new Error("requireRole() must run after authenticate()");
    if (ROLE_RANK[req.user.role] < ROLE_RANK[role]) {
      log.warn("refused: role too low", { user: req.user.username, role: req.user.role, needs: role, method: req.method, path: req.path });
      throw new HttpError(403, `forbidden: this needs the ${role} role`);
    }
    next();
  };
}
