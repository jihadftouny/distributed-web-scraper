import { describe, expect, it } from "vitest";

import { loadConfig } from "./config.js";

describe("loadConfig", () => {
  it("applies defaults when env vars are missing", () => {
    const config = loadConfig({});
    expect(config.PORT).toBe(3000);
    expect(config.REDIS_URL).toBe("redis://localhost:6379");
    expect(config.NODE_ENV).toBe("development");
    expect(config.LOG_LEVEL).toBe("info");
  });

  it("the default User-Agent names the crawler and carries a contact address (brief: compliance)", () => {
    const config = loadConfig({});
    expect(config.USER_AGENT).toMatch(/^FtounyCourseCrawler\/\d/);
    expect(config.USER_AGENT).toMatch(/contact: \S+@\S+\.\w+/);
  });

  it("rejects an unknown LOG_LEVEL", () => {
    expect(() => loadConfig({ LOG_LEVEL: "loud" })).toThrow(/Invalid environment configuration/);
  });

  it("coerces PORT from a string", () => {
    const config = loadConfig({ PORT: "8080" });
    expect(config.PORT).toBe(8080);
  });

  it("rejects a non-numeric PORT with a clear error", () => {
    expect(() => loadConfig({ PORT: "not-a-number" })).toThrow(
      /Invalid environment configuration/,
    );
  });
});
