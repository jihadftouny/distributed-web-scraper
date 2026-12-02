import express from "express";

import { loadConfig } from "../shared/config.js";
import { createLogger, setLogLevel } from "../shared/logger.js";

/**
 * The API (ADR-011: Express, the framework of the course's handbooks and the
 * final project's starter kit). For now only the health check; Step 5c adds
 * the logins and the endpoints.
 */

const log = createLogger("api");
const config = loadConfig();
setLogLevel(config.LOG_LEVEL);

const app = express();
app.disable("x-powered-by");

app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "api", time: new Date().toISOString() });
});

const server = app.listen(config.PORT, "0.0.0.0", () => log.info("listening", { port: config.PORT }));
server.on("error", (error) => {
  log.error("could not start", { error });
  process.exit(1);
});
