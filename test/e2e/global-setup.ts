import { createLogger, setLogLevel } from "../../src/shared/logger.js";
import { applyStackEnv, assertThrowawayStack, hasCredentials, stackConfig } from "../stack/config.js";
import { isRunning } from "../stack/stack.js";

/**
 * Before any e2e test: the guard (never the real stack), the test stack must
 * be up with its credentials known, and this process's environment (which the
 * test workers and the prove:* commands inherit) is aimed at it.
 */
const log = createLogger("e2e-setup");
setLogLevel("info");

export default function globalSetup(): void {
  const config = stackConfig();
  assertThrowawayStack(config);
  if (!isRunning(config)) throw new Error(`[e2e] the test stack (project ${config.project}) isn't running: npm run test:stack:up, or npm run test:e2e (starts and stops it)`);
  if (!hasCredentials(config)) throw new Error("[e2e] no credentials for the test stack: start it with npm run test:stack:up");
  applyStackEnv(config);
  log.info("e2e tests against the test stack", { project: config.project, ui: config.urls.ui, api: config.urls.api, site: config.urls.site, full: process.env.E2E_FULL === "1" });
}
