import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { loadApiConfig, logSecretsOrigin, randomToken, type ApiConfig } from "./config.js";

/** Values a test sets itself: never read from a committed file (ADR-019). */
const set = { JWT_SECRET: "s".repeat(32), ADMIN_PASSWORD: "admin-password", VIEWER_PASSWORD: "viewer-password" };
const empty = { JWT_SECRET: "", ADMIN_PASSWORD: "", VIEWER_PASSWORD: "" };

/** Every line a logger was given, message and fields together. */
function lines(log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> }): string[] {
  return [...log.info.mock.calls, ...log.warn.mock.calls].map(([message, fields]) => `${String(message)} ${JSON.stringify(fields ?? {})}`);
}

function fakeLogger() {
  return { info: vi.fn(), warn: vi.fn() };
}

describe("loadApiConfig: values set in the environment win; empty ones are made at start-up (ADR-019)", () => {
  it("reads the secret and the two accounts as they are set; usernames default to admin and viewer; nothing generated", () => {
    const config = loadApiConfig(set);
    expect(config).toMatchObject({ ...set, ADMIN_USERNAME: "admin", VIEWER_USERNAME: "viewer", COOKIE_SECURE: false });
    expect(config.generated).toEqual({ jwtSecret: false, adminPassword: false, viewerPassword: false });
    expect(config.PORT).toBe(3000); // the shared settings come along
  });

  it("an empty or missing secret: a random one of 64 characters, different at every start", () => {
    for (const env of [{ ...set, JWT_SECRET: "" }, { ...set, JWT_SECRET: undefined }]) {
      const config = loadApiConfig(env);
      expect(config.JWT_SECRET).toMatch(/^[A-Za-z0-9_-]{64}$/);
      expect(config.generated).toEqual({ jwtSecret: true, adminPassword: false, viewerPassword: false });
      expect(config.ADMIN_PASSWORD).toBe(set.ADMIN_PASSWORD);
    }
    expect(loadApiConfig(empty).JWT_SECRET).not.toBe(loadApiConfig(empty).JWT_SECRET);
  });

  it("an empty or missing password: a random one of 24 characters, for each account on its own", () => {
    const config = loadApiConfig({ ...set, ADMIN_PASSWORD: "", VIEWER_PASSWORD: undefined });
    expect(config.ADMIN_PASSWORD).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(config.VIEWER_PASSWORD).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(config.ADMIN_PASSWORD).not.toBe(config.VIEWER_PASSWORD);
    expect(config.generated).toEqual({ jwtSecret: false, adminPassword: true, viewerPassword: true });
  });

  it("the generator is only asked for what is empty", () => {
    const generate = vi.fn((bytes: number) => `generated-${bytes}-bytes-of-randomness-for-this-test`);
    const config = loadApiConfig({ ...set, VIEWER_PASSWORD: "" }, generate);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(config.VIEWER_PASSWORD).toBe("generated-18-bytes-of-randomness-for-this-test");
    expect(config).toMatchObject({ JWT_SECRET: set.JWT_SECRET, ADMIN_PASSWORD: set.ADMIN_PASSWORD });
  });

  it("a value that is set must still be long enough; one name for both accounts is refused", () => {
    expect(() => loadApiConfig({ ...set, JWT_SECRET: "short" })).toThrow(/JWT_SECRET must be at least 32 characters \(or leave it empty/);
    expect(() => loadApiConfig({ ...set, VIEWER_PASSWORD: "1234" })).toThrow(/VIEWER_PASSWORD must be at least 8 characters/);
    expect(() => loadApiConfig({ ...set, VIEWER_USERNAME: "admin" })).toThrow(/must differ/);
  });

  it("COOKIE_SECURE=true sends the cookie over HTTPS only", () => {
    expect(loadApiConfig({ ...set, COOKIE_SECURE: "true" }).COOKIE_SECURE).toBe(true);
    expect(() => loadApiConfig({ ...set, COOKIE_SECURE: "yes" })).toThrow(/COOKIE_SECURE/);
  });

  it("randomToken: URL-safe text from random bytes", () => {
    expect(randomToken(48)).toHaveLength(64);
    expect(randomToken(18)).toHaveLength(24);
  });
});

describe("logSecretsOrigin: what the start-up log says", () => {
  it("a generated password is printed exactly once, naming the setting to choose your own; the secret never is", () => {
    const config: ApiConfig = loadApiConfig(empty);
    const log = fakeLogger();
    logSecretsOrigin(config, log);

    const all = lines(log);
    expect(all.filter((line) => line.includes(config.ADMIN_PASSWORD))).toEqual([
      expect.stringMatching(/^admin password \(generated, set ADMIN_PASSWORD in \.env to choose your own\): /),
    ]);
    expect(all.filter((line) => line.includes(config.VIEWER_PASSWORD))).toHaveLength(1);
    expect(all.some((line) => line.includes(config.JWT_SECRET))).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/^JWT_SECRET is empty: a random secret was generated/));
  });

  it("values set in the environment: no password and no secret in the log", () => {
    const config = loadApiConfig(set);
    const log = fakeLogger();
    logSecretsOrigin(config, log);
    const all = lines(log);
    for (const value of [set.JWT_SECRET, set.ADMIN_PASSWORD, set.VIEWER_PASSWORD]) expect(all.some((line) => line.includes(value))).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
    expect(all).toContainEqual(expect.stringMatching(/^admin password: set in the environment/));
  });
});

describe(".env.example (committed): the names only, never a value for a secret", () => {
  it("JWT_SECRET, ADMIN_PASSWORD and VIEWER_PASSWORD are listed, and empty", () => {
    const text = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");
    for (const name of ["JWT_SECRET", "ADMIN_PASSWORD", "VIEWER_PASSWORD"]) {
      expect(text).toMatch(new RegExp(`^${name}=$`, "m"));
    }
  });
});
