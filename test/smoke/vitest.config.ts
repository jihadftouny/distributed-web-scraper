import { defineConfig } from "vitest/config";

/**
 * The smoke layer (docs/testing.md): a few dozen fast checks against the
 * throwaway test stack (docker-compose.test.yml), never the real one.
 * `npm run test:smoke` starts the stack, runs this, and stops it (KEEP_STACK=1
 * keeps it). Run on its own against a stack that is already up:
 *   npx vitest run --config test/smoke/vitest.config.ts
 */
export default defineConfig({
  test: {
    name: "smoke",
    include: ["test/smoke/**/*.smoke.test.ts"],
    globalSetup: ["test/smoke/global.ts"],
    // In order, one file at a time: the endpoint checks use the ids the tiny crawl made.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    reporters: ["verbose"],
  },
});
