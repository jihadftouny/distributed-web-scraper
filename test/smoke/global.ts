import { createLogger, setLogLevel } from "../../src/shared/logger.js";
import { assertThrowawayStack, hasCredentials, stackConfig } from "../stack/config.js";
import { isRunning } from "../stack/stack.js";

/**
 * Before any smoke test: the guard (never the real stack), then the test
 * stack must be up with its credentials known.
 */
const log = createLogger("smoke-setup");
setLogLevel("info");

export default function setup(): void {
  const config = stackConfig();
  assertThrowawayStack(config);
  if (!isRunning(config)) throw new Error(`[smoke] the test stack (project ${config.project}) isn't running: npm run test:stack:up, or npm run test:smoke (starts and stops it)`);
  if (!hasCredentials(config)) throw new Error("[smoke] no credentials for the test stack: set TEST_ADMIN_PASSWORD, TEST_VIEWER_PASSWORD and TEST_JWT_SECRET, or start it with npm run test:stack:up");
  log.info("smoke tests against the test stack", { project: config.project, api: config.urls.api, ui: config.urls.ui });
}
