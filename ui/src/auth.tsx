import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import { api, ApiError, setUnauthorizedHandler } from "./api";
import { createLogger } from "./logger";
import type { User } from "./types";

/**
 * Who's signed in (ADR-016): one React Context that every page reads with
 * useAuth(), instead of passing the user down by hand.
 *
 * - The token is in an HttpOnly cookie the browser sends by itself; this
 *   code only ever holds the user and the role.
 * - After a reload, the app asks GET /auth/me who's signed in (the cookie
 *   survives a reload; React's memory doesn't).
 * - Any 401 from the API (the hour ran out) forgets the user, and the routes
 *   send them to the login page.
 */

const log = createLogger("auth");

export interface Auth {
  user: User | null;
  /** True until GET /auth/me has answered once: nobody is sent to the login page before that. */
  checking: boolean;
  /** True after Sign out (not after a 401): the login page then forgets the page the user was on. */
  signedOut: boolean;
  login(username: string, password: string): Promise<void>;
  logout(): Promise<void>;
}

const AuthContext = createContext<Auth | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);
  const [signedOut, setSignedOut] = useState(false);

  // On load (and after a reload): who's signed in? A 401 just means nobody is.
  useEffect(() => {
    const controller = new AbortController();
    api.me(controller.signal).then(
      (me) => {
        log.info("signed in already (the cookie)", { username: me.username, role: me.role, expiresAt: me.expiresAt });
        setUser(me);
        setChecking(false);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return; // StrictMode's first run, cancelled by the cleanup below
        if (error instanceof ApiError && error.status === 401) log.info("not signed in");
        else log.error("could not ask who's signed in", { error });
        setChecking(false);
      },
    );
    return () => controller.abort();
  }, []);

  // Any 401 after that: the session is over (tokens last an hour, no refresh).
  useEffect(() => {
    setUnauthorizedHandler(() => {
      log.warn("the API answered 401: signed out, back to the login page");
      setUser(null);
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    // The answer carries the token too (for scripts); the browser already has it in the cookie.
    const { user: signedIn } = await api.login(username, password);
    log.info("signed in", { username: signedIn.username, role: signedIn.role, expiresAt: signedIn.expiresAt });
    setSignedOut(false);
    setUser(signedIn);
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logout(); // clears the cookie
      log.info("signed out");
    } catch (error) {
      log.warn("sign-out call failed; forgetting the user here anyway", { error });
    }
    setSignedOut(true);
    setUser(null);
  }, []);

  // A new object only when something in it changes, so readers don't re-render for nothing.
  const value = useMemo(() => ({ user, checking, signedOut, login, logout }), [user, checking, signedOut, login, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): Auth {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error("useAuth() must be used inside <AuthProvider>");
  return auth;
}
