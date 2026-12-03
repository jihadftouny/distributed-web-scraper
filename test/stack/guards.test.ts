import { describe, expect, it } from "vitest";

import { assertTestTargets, databaseName, redisDb } from "../support/services.js";
import { assertThrowawayStack, childEnv, REAL_PROJECT, stackConfig } from "./config.js";

/** The guards that keep every test layer off the real data (docs/testing.md, "Your real data is safe"). */
const none = { jwtSecret: "s", adminPassword: "a", viewerPassword: "v" };

describe("the integration guard: a test database and a test Redis db, or nothing runs", () => {
  it("accepts a database ending in _test and a Redis db other than 0", () => {
    expect(() => assertTestTargets("postgres://u:p@localhost:5432/scraper_test", "redis://localhost:6379/15")).not.toThrow();
    expect(databaseName("postgres://u:p@localhost:5432/scraper_test")).toBe("scraper_test");
    expect(redisDb("redis://localhost:6379/15")).toBe(15);
  });

  it("refuses the real database, and Redis db 0 whether it is named or not", () => {
    expect(() => assertTestTargets("postgres://u:p@localhost:5432/scraper", "redis://localhost:6379/15")).toThrow(/"scraper" doesn't end in _test/);
    expect(() => assertTestTargets("postgres://u:p@localhost:5432/scraper_test", "redis://localhost:6379")).toThrow(/real data's db/);
    expect(() => assertTestTargets("postgres://u:p@localhost:5432/scraper_test", "redis://localhost:6379/0")).toThrow(/real data's db/);
  });
});

describe("the stack guard: smoke and e2e only ever run against a throwaway stack", () => {
  it("the defaults are a throwaway stack beside the real one", () => {
    const config = stackConfig({}, none);
    expect(config.project).toBe("scraper-test");
    expect(config.ports).toEqual({ api: 3100, ui: 8180, site: 4200, db: 55432, redis: 56379 });
    expect(() => assertThrowawayStack(config, {})).not.toThrow();
  });

  it("refuses the real stack's project name, and a name without test in it", () => {
    expect(() => assertThrowawayStack(stackConfig({ TEST_STACK_PROJECT: REAL_PROJECT }, none), {})).toThrow(/compose project/);
    expect(() => assertThrowawayStack(stackConfig({ TEST_STACK_PROJECT: "scraper" }, none), {})).toThrow(/compose project/);
  });

  it("refuses any port the real stack publishes: its defaults, or the ones its settings name", () => {
    expect(() => assertThrowawayStack(stackConfig({ TEST_API_PORT: "3000" }, none), {})).toThrow(/api port 3000/);
    expect(() => assertThrowawayStack(stackConfig({ TEST_DB_PORT: "5432" }, none), {})).toThrow(/db port 5432/);
    expect(() => assertThrowawayStack(stackConfig({ TEST_UI_PORT: "9090" }, none), { UI_PORT: "9090" })).toThrow(/ui port 9090 is the real stack's \(UI_PORT\)/);
  });

  it("aims every child process (the prove:* commands' docker compose, their DATABASE_URL and REDIS_URL) at the test stack", () => {
    const env = childEnv(stackConfig({}, none), { DATABASE_URL: "postgres://real/scraper", REDIS_URL: "redis://real:6379" });
    expect(env).toMatchObject({
      COMPOSE_PROJECT_NAME: "scraper-test",
      DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:55432/scraper_test",
      REDIS_URL: "redis://127.0.0.1:56379",
      TEST_SERVER_HOST_URL: "http://127.0.0.1:4200",
    });
    expect(env.COMPOSE_FILE).toContain("docker-compose.test.yml");
  });
});
