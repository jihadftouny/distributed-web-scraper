import { configDefaults, defineConfig } from "vitest/config";

/**
 * The repo's vitest layers (docs/testing.md). ui/ is its own package with its
 * own tests (npm run test:ui); the smoke layer has its own config
 * (test/smoke/vitest.config.ts) and the e2e layer is Playwright (test/e2e/).
 *
 *   unit         src/**\/*.test.ts (not *.integration.test.ts) and the harness's own
 *                tests (test/stack, test/support): pure, no services.
 *                Their DATABASE_URL and REDIS_URL point at a closed port, so a
 *                test that reaches for Postgres or Redis by mistake fails fast.
 *   integration  src/**\/*.integration.test.ts: real Redis and Postgres (and the
 *                headless browser), on targets of their own: the database
 *                scraper_test and Redis db 15 (test/support/services.ts), created
 *                fresh by the global setup, which refuses the real data.
 */
const NOWHERE = {
  DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:9/unit_tests_use_no_database_test",
  REDIS_URL: "redis://127.0.0.1:9/15",
  TEST_DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:9/unit_tests_use_no_database_test",
  TEST_REDIS_URL: "redis://127.0.0.1:9/15",
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          // The crawler's and the API's, plus the test harness's own (its guards).
          include: ["src/**/*.test.ts", "test/stack/**/*.test.ts", "test/support/**/*.test.ts"],
          exclude: [...configDefaults.exclude, "ui/**", "src/**/*.integration.test.ts"],
          env: NOWHERE,
        },
      },
      {
        test: {
          name: "integration",
          include: ["src/**/*.integration.test.ts"],
          exclude: [...configDefaults.exclude, "ui/**"],
          globalSetup: ["test/support/integration.global.ts"],
          setupFiles: ["test/support/integration.env.ts"],
        },
      },
    ],
  },
});
