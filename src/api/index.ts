import Fastify from "fastify";

import { loadConfig } from "../shared/config.js";

const config = loadConfig();
const app = Fastify({ logger: true });

app.get("/health", async () => {
  return { status: "ok", service: "api", time: new Date().toISOString() };
});

try {
  await app.listen({ port: config.PORT, host: "0.0.0.0" });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
