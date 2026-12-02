import type { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { describe, expect, it } from "vitest";

import { createAccounts, findToken, requireRole, signToken, TOKEN_LIFETIME_S, tokenCookie, verifyToken, type AuthenticatedUser } from "./auth.js";
import { HttpError } from "./http.js";

const SECRET = "unit-test-secret-0123456789abcdef";
const admin = { username: "admin", role: "admin" as const };

describe("tokens (ADR-013): signed, an hour long, the role inside", () => {
  it("a fresh token carries the user and the role, and expires an hour after it was made", () => {
    const now = Math.floor(Date.UTC(2026, 11, 2, 10, 0, 0) / 1000);
    const { token, user } = signToken(admin, SECRET, now);
    expect(user).toEqual({ username: "admin", role: "admin", expiresAt: "2026-12-02T11:00:00.000Z" });
    expect(jwt.decode(token)).toMatchObject({ sub: "admin", role: "admin", iat: now, exp: now + TOKEN_LIFETIME_S });
  });

  it("verifies a token it signed", () => {
    const { token, user } = signToken(admin, SECRET);
    expect(verifyToken(token, SECRET)).toEqual({ ok: true, user });
  });

  it("an hour later the same token is expired", () => {
    const twoHoursAgo = Math.floor(Date.now() / 1000) - 2 * TOKEN_LIFETIME_S;
    expect(verifyToken(signToken(admin, SECRET, twoHoursAgo).token, SECRET)).toEqual({ ok: false, reason: "expired" });
  });

  it("refuses a token signed with another secret, an edited one, an unsigned one, and one with claims that aren't ours", () => {
    expect(verifyToken(signToken(admin, "another-secret-0123456789abcdef!").token, SECRET)).toEqual({ ok: false, reason: "invalid" });

    // A viewer's token edited to say admin: the signature no longer matches.
    const viewerToken = signToken({ username: "viewer", role: "viewer" }, SECRET).token;
    const [header, , signature] = viewerToken.split(".");
    const forgedClaims = Buffer.from(JSON.stringify({ sub: "viewer", role: "admin", exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url");
    expect(verifyToken(`${header}.${forgedClaims}.${signature}`, SECRET)).toEqual({ ok: false, reason: "invalid" });

    // alg "none": a token that claims it needs no signature.
    const unsigned = jwt.sign({ sub: "admin", role: "admin" }, "", { algorithm: "none", expiresIn: 600 });
    expect(verifyToken(unsigned, SECRET)).toEqual({ ok: false, reason: "invalid" });

    const wrongRole = jwt.sign({ sub: "admin", role: "root" }, SECRET, { expiresIn: 600 });
    expect(verifyToken(wrongRole, SECRET)).toEqual({ ok: false, reason: "invalid" });
    expect(verifyToken("not.a.token", SECRET)).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("findToken: the Bearer header first, then the cookie (ADR-016)", () => {
  it("reads a Bearer token from the header", () => {
    expect(findToken("Bearer abc.def.ghi", undefined)).toEqual({ token: "abc.def.ghi", from: "header" });
    expect(findToken("bearer abc", {})).toEqual({ token: "abc", from: "header" });
  });

  it("reads the cookie when there's no Bearer header", () => {
    expect(findToken(undefined, { token: "from-cookie" })).toEqual({ token: "from-cookie", from: "cookie" });
    expect(findToken("Basic dXNlcjpwdw==", { token: "from-cookie" })).toEqual({ token: "from-cookie", from: "cookie" });
  });

  it("the header wins when both are there", () => {
    expect(findToken("Bearer from-header", { token: "from-cookie" })).toEqual({ token: "from-header", from: "header" });
  });

  it("nothing usable: null", () => {
    expect(findToken(undefined, undefined)).toBeNull();
    expect(findToken("Bearer", { token: "" })).toBeNull();
    expect(findToken(undefined, { other: "x" })).toBeNull();
  });
});

describe("the login cookie (ADR-016)", () => {
  it("is HttpOnly and SameSite=Strict, for the whole site, as long as the token", () => {
    expect(tokenCookie(false)).toEqual({ httpOnly: true, sameSite: "strict", secure: false, path: "/", maxAge: TOKEN_LIFETIME_S * 1000 });
    expect(tokenCookie(true).secure).toBe(true);
  });
});

describe("the two accounts: passwords kept only as bcrypt hashes", () => {
  it("the right password signs in with the account's role; a wrong password or an unknown name doesn't", async () => {
    const accounts = await createAccounts(
      [
        { username: "admin", password: "admin-password", role: "admin" },
        { username: "viewer", password: "viewer-password", role: "viewer" },
      ],
      4, // the lowest work factor: the test checks the logic, not the cost
    );
    expect(await accounts.check("admin", "admin-password")).toEqual({ username: "admin", role: "admin" });
    expect(await accounts.check("viewer", "viewer-password")).toEqual({ username: "viewer", role: "viewer" });
    expect(await accounts.check("viewer", "admin-password")).toBeNull();
    expect(await accounts.check("nobody", "admin-password")).toBeNull();
  });
});

describe("requireRole: an admin can do everything a viewer can (ADR-013)", () => {
  const run = (role: "admin" | "viewer", user: AuthenticatedUser | undefined): unknown => {
    let passed = false;
    try {
      requireRole(role)({ user, method: "POST", path: "/crawls" } as Request, {} as Response, () => {
        passed = true;
      });
    } catch (error) {
      return error;
    }
    return passed;
  };
  const viewer: AuthenticatedUser = { username: "viewer", role: "viewer", expiresAt: "2026-12-02T11:00:00.000Z" };
  const adminUser: AuthenticatedUser = { ...viewer, username: "admin", role: "admin" };

  it("admin routes: an admin passes, a viewer gets 403", () => {
    expect(run("admin", adminUser)).toBe(true);
    const refused = run("admin", viewer);
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).status).toBe(403);
  });

  it("viewer routes: both pass", () => {
    expect(run("viewer", viewer)).toBe(true);
    expect(run("viewer", adminUser)).toBe(true);
  });

  it("without authenticate() first, it's a bug in the routes, not a 4xx", () => {
    expect(run("admin", undefined)).not.toBeInstanceOf(HttpError);
  });
});
