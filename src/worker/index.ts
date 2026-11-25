import { Redis } from "ioredis";

import { loadConfig } from "../shared/config.js";

const config = loadConfig();
const redis = new Redis(config.REDIS_URL);

async function main(): Promise<void> {
  await redis.ping();
  console.log(
    `[worker] alive — connected to Redis, waiting for jobs (queue wiring arrives in M3)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
