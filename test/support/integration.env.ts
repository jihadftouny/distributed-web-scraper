import { assertTestTargets, DATABASE_URL, REDIS_URL } from "./services.js";

/**
 * Setup file of the integration project, run in each test worker before its
 * test files: the guard again (a worker could be started on its own), then
 * the app's own settings point at the test targets, so code that calls
 * loadConfig() (the crawl services, startCrawl) lands there too, never on a
 * DATABASE_URL or REDIS_URL from a developer's .env.
 */
assertTestTargets();
process.env.DATABASE_URL = DATABASE_URL;
process.env.REDIS_URL = REDIS_URL;
