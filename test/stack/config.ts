import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The throwaway test stack's settings (docker-compose.test.yml), shared by the
 * harness (stack.ts, run.ts), the smoke tests and the end-to-end tests.
 *
 * Everything comes from the environment, with defaults that sit beside the
 * real stack:
 *   TEST_STACK_PROJECT  scraper-test      the compose project
 *   TEST_API_PORT       3100              the API
 *   TEST_UI_PORT        8180              the UI (nginx)
 *   TEST_SITE_PORT      4200              the local test site
 *   TEST_DB_PORT        55432             Postgres (database scraper_test)
 *   TEST_REDIS_PORT     56379             Redis
 *   TEST_JWT_SECRET, TEST_ADMIN_PASSWORD, TEST_VIEWER_PASSWORD
 *                       the stack's credentials; when unset, made at random when
 *                       the stack starts and kept in .test-stack/stack.json
 *                       (git-ignored) while it runs, so KEEP_STACK=1 and a
 *                       later `npm run test:e2e` can sign in. Never a committed file.
 *
 * assertThrowawayStack() is the guard: smoke, e2e and the stack commands
 * refuse to run against the real stack's project name or any of its ports.
 */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const STATE_DIR = join(REPO_ROOT, ".test-stack");
const STATE_FILE = join(STATE_DIR, "stack.json");

/** The real stack: compose's default project name (the folder's name) and the ports docker-compose.yml publishes by default. */
export const REAL_PROJECT = basename(REPO_ROOT).toLowerCase().replace(/[^a-z0-9_-]/g, "");
const REAL_PORT_DEFAULTS = { PORT: 3000, UI_PORT: 8080, TEST_SERVER_HOST_PORT: 4100, DB_PORT: 5432, REDIS_PORT: 6379 } as const;

export interface Credentials {
  jwtSecret: string;
  adminPassword: string;
  viewerPassword: string;
}

export interface StackConfig {
  project: string;
  composeFiles: string[];
  ports: { api: number; ui: number; site: number; db: number; redis: number };
  /** As the host (tests, the prove:* commands) reaches them. */
  urls: { api: string; ui: string; site: string; database: string; redis: string };
  /** As the workers reach the test site inside the stack's network. */
  siteUrlInside: string;
  credentials: Credentials;
}

function port(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > 65535) throw new Error(`${name} must be a port number (got "${raw}")`);
  return value;
}

/** The stack's settings. Credentials: the environment's, else the running stack's saved ones, else empty (a stack about to start gets newCredentials()). */
export function stackConfig(env: NodeJS.ProcessEnv = process.env, credentials: Credentials | null = readCredentials(env)): StackConfig {
  const ports = {
    api: port(env, "TEST_API_PORT", 3100),
    ui: port(env, "TEST_UI_PORT", 8180),
    site: port(env, "TEST_SITE_PORT", 4200),
    db: port(env, "TEST_DB_PORT", 55432),
    redis: port(env, "TEST_REDIS_PORT", 56379),
  };
  return {
    project: env.TEST_STACK_PROJECT || "scraper-test",
    composeFiles: ["docker-compose.yml", "docker-compose.test.yml"],
    ports,
    urls: {
      api: `http://127.0.0.1:${ports.api}`,
      ui: `http://127.0.0.1:${ports.ui}`,
      site: `http://127.0.0.1:${ports.site}`,
      database: `postgres://postgres:postgres@127.0.0.1:${ports.db}/scraper_test`,
      redis: `redis://127.0.0.1:${ports.redis}`,
    },
    siteUrlInside: "http://testserver:4100",
    credentials: credentials ?? { jwtSecret: "", adminPassword: "", viewerPassword: "" },
  };
}

/**
 * The guard. Throws unless the target is a throwaway stack: a project name
 * other than the real one (and with "test" in it), no port the real stack
 * publishes (its defaults, or PORT/UI_PORT/... when set), and a database
 * whose name ends in _test.
 */
export function assertThrowawayStack(config: StackConfig, env: NodeJS.ProcessEnv = process.env): void {
  const problems: string[] = [];
  if (config.project === REAL_PROJECT || !config.project.includes("test")) {
    problems.push(`the compose project "${config.project}" is the real stack's or has no "test" in its name (TEST_STACK_PROJECT)`);
  }
  const realPorts = new Map<number, string>();
  for (const [name, fallback] of Object.entries(REAL_PORT_DEFAULTS)) {
    realPorts.set(fallback, `${name} default`);
    const set = Number(env[name]);
    if (Number.isInteger(set) && set > 0) realPorts.set(set, name);
  }
  for (const [service, value] of Object.entries(config.ports)) {
    const real = realPorts.get(value);
    if (real) problems.push(`the test ${service} port ${value} is the real stack's (${real})`);
  }
  if (!new URL(config.urls.database).pathname.endsWith("_test")) problems.push(`the database ${config.urls.database} doesn't end in _test`);
  if (problems.length > 0) throw new Error(`[test-stack] refusing to run against the real stack: ${problems.join("; ")}`);
}

/**
 * The variables that aim a process at the test stack: compose at the test
 * project, the app's URLs at the test stack, its credentials. The harness puts
 * them into its own environment (applyStackEnv) and every child it starts
 * inherits them, with the rest of the environment.
 */
export function stackEnv(config: StackConfig): Record<string, string> {
  return {
    // Any `docker compose` a child runs (the prove:* commands do) lands on the test project.
    COMPOSE_PROJECT_NAME: config.project,
    COMPOSE_FILE: config.composeFiles.join(delimiter),
    COMPOSE_PATH_SEPARATOR: delimiter,
    TEST_STACK_PROJECT: config.project,
    TEST_API_PORT: String(config.ports.api),
    TEST_UI_PORT: String(config.ports.ui),
    TEST_SITE_PORT: String(config.ports.site),
    TEST_DB_PORT: String(config.ports.db),
    TEST_REDIS_PORT: String(config.ports.redis),
    TEST_JWT_SECRET: config.credentials.jwtSecret,
    TEST_ADMIN_PASSWORD: config.credentials.adminPassword,
    TEST_VIEWER_PASSWORD: config.credentials.viewerPassword,
    // What the prove:* commands and any loadConfig() read: the test stack, never the real one.
    DATABASE_URL: config.urls.database,
    REDIS_URL: config.urls.redis,
    TEST_SERVER_HOST_URL: config.urls.site,
  };
}

/** Aims this process, and every child it starts from now on, at the test stack. */
export function applyStackEnv(config: StackConfig): void {
  Object.assign(process.env, stackEnv(config));
}

function readCredentials(env: NodeJS.ProcessEnv): Credentials | null {
  if (env.TEST_JWT_SECRET && env.TEST_ADMIN_PASSWORD && env.TEST_VIEWER_PASSWORD) {
    return { jwtSecret: env.TEST_JWT_SECRET, adminPassword: env.TEST_ADMIN_PASSWORD, viewerPassword: env.TEST_VIEWER_PASSWORD };
  }
  if (!existsSync(STATE_FILE)) return null;
  const saved = JSON.parse(readFileSync(STATE_FILE, "utf8")) as { credentials?: Credentials };
  return saved.credentials ?? null;
}

/** Credentials for a stack about to start: the environment's if set, else new random ones, saved (git-ignored) for the stack's lifetime. */
export function newCredentials(env: NodeJS.ProcessEnv = process.env): { credentials: Credentials; source: "environment" | "generated" } {
  if (env.TEST_JWT_SECRET && env.TEST_ADMIN_PASSWORD && env.TEST_VIEWER_PASSWORD) {
    return { credentials: { jwtSecret: env.TEST_JWT_SECRET, adminPassword: env.TEST_ADMIN_PASSWORD, viewerPassword: env.TEST_VIEWER_PASSWORD }, source: "environment" };
  }
  const credentials = {
    jwtSecret: randomBytes(48).toString("base64url"),
    adminPassword: `t-${randomBytes(18).toString("base64url")}`,
    viewerPassword: `t-${randomBytes(18).toString("base64url")}`,
  };
  return { credentials, source: "generated" };
}

export function saveState(config: StackConfig): void {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify({ project: config.project, savedAt: new Date().toISOString(), credentials: config.credentials }, null, 2));
}

export function clearState(): void {
  rmSync(STATE_FILE, { force: true });
}

export function hasCredentials(config: StackConfig): boolean {
  return Boolean(config.credentials.jwtSecret && config.credentials.adminPassword && config.credentials.viewerPassword);
}
