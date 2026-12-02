import { describe, expect, it } from "vitest";

import { loadApiConfig } from "./config.js";

const valid = { JWT_SECRET: "s".repeat(32), ADMIN_PASSWORD: "admin-password", VIEWER_PASSWORD: "viewer-password" };

describe("loadApiConfig: the API's secrets come from the environment, never from the code", () => {
  it("reads the secret and the two accounts; usernames default to admin and viewer; the cookie isn't HTTPS-only", () => {
    const config = loadApiConfig(valid);
    expect(config).toMatchObject({ ...valid, ADMIN_USERNAME: "admin", VIEWER_USERNAME: "viewer", COOKIE_SECURE: false });
    expect(config.PORT).toBe(3000); // the shared settings come along
  });

  it("a missing secret or password stops the start-up, saying where to set it", () => {
    expect(() => loadApiConfig({ ...valid, JWT_SECRET: undefined })).toThrow(/JWT_SECRET is not set \(copy \.env\.example to \.env/);
    expect(() => loadApiConfig({ ...valid, ADMIN_PASSWORD: undefined })).toThrow(/ADMIN_PASSWORD is not set/);
    expect(() => loadApiConfig({ ...valid, VIEWER_PASSWORD: undefined })).toThrow(/VIEWER_PASSWORD is not set/);
  });

  it("refuses a short secret, a short password, and one name for both accounts", () => {
    expect(() => loadApiConfig({ ...valid, JWT_SECRET: "short" })).toThrow(/JWT_SECRET must be at least 32 characters/);
    expect(() => loadApiConfig({ ...valid, VIEWER_PASSWORD: "1234" })).toThrow(/VIEWER_PASSWORD must be at least 8 characters/);
    expect(() => loadApiConfig({ ...valid, VIEWER_USERNAME: "admin" })).toThrow(/must differ/);
  });

  it("COOKIE_SECURE=true sends the cookie over HTTPS only", () => {
    expect(loadApiConfig({ ...valid, COOKIE_SECURE: "true" }).COOKIE_SECURE).toBe(true);
    expect(() => loadApiConfig({ ...valid, COOKIE_SECURE: "yes" })).toThrow(/COOKIE_SECURE/);
  });
});
