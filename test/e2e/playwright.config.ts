import { defineConfig } from "playwright/test";

import { stackConfig } from "../stack/config.js";

/**
 * The end-to-end layer (docs/testing.md): Playwright against the throwaway
 * test stack (docker-compose.test.yml), never the real one.
 * `npm run test:e2e` starts the stack, runs this, and stops it; on its own,
 * against a stack that is up: npx playwright test -c test/e2e/playwright.config.ts
 *
 *   proofs  the brief's behaviours through the prove:* commands, each asserting its PASS
 *           (small sizes by default; E2E_FULL=1, `npm run test:e2e:full`, runs their full sizes)
 *   ui      the UI flows in a headless Chromium, after the proofs (it reads the
 *           AUB copy's three versions and the dead letters they leave)
 *
 * One worker, in order: the tests share one stack and its data.
 * A failed UI test saves a screenshot and the browser's console, a failed
 * proof its full output, under test-results/e2e/ (git-ignored); the HTML
 * report goes to playwright-report/.
 */
const config = stackConfig();
const full = process.env.E2E_FULL === "1";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.e2e\.ts$/,
  outputDir: "../../test-results/e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  timeout: full ? 600_000 : 120_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { outputFolder: "../../playwright-report", open: "never" }]],
  globalSetup: "./global-setup.ts",
  use: {
    baseURL: config.urls.ui,
    viewport: { width: 1400, height: 1000 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "proofs", testMatch: /proofs\.e2e\.ts$/ },
    { name: "ui", testMatch: /ui\.e2e\.ts$/, dependencies: ["proofs"] },
  ],
});
