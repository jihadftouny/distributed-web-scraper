import { createLogger, setLogLevel, type LogLevel } from "../shared/logger.js";
import { startTestServer } from "./server.js";

/**
 * Runs the local test site on its own (a container in compose, or `npm run testserver`).
 *   TEST_SERVER_PORT (4100)  TEST_SERVER_PAGES (600)  TEST_SERVER_LATENCY_MS (0)
 */
const log = createLogger("testserver");
setLogLevel((process.env.LOG_LEVEL as LogLevel | undefined) ?? "info");

const server = await startTestServer({
  port: Number(process.env.TEST_SERVER_PORT ?? 4100),
  pages: Number(process.env.TEST_SERVER_PAGES ?? 600),
  latencyMs: Number(process.env.TEST_SERVER_LATENCY_MS ?? 0),
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    log.info("stopping", { signal });
    void server.close().then(() => process.exit(0));
  });
}
