import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createLogger, setLogLevel } from "../../src/shared/logger.js";
import { applyStackEnv, assertThrowawayStack, clearState, hasCredentials, newCredentials, REAL_PROJECT, REPO_ROOT, saveState, stackConfig, type StackConfig } from "./config.js";

/**
 * The throwaway test stack's lifecycle (docker-compose.test.yml).
 *
 *   npm run test:stack:up       build and start it (TEST_STACK_WORKERS workers, default 2), wait until healthy
 *   npm run test:stack:down     stop it and delete its data (docker compose down -v)
 *   npm run test:stack:status   is it running, where, and with which project
 *
 * Every call goes through compose() with `-p <test project> -f docker-compose.yml
 * -f docker-compose.test.yml`, after the guard (config.ts). Nothing here
 * names or touches the real stack's project or volumes.
 */
const log = createLogger("test-stack");
setLogLevel("info");

export const STACK_WORKERS = Number(process.env.TEST_STACK_WORKERS ?? 2);

/** Runs `docker compose` on the test project. Output streams through (a build on a slow connection should be seen moving). */
export async function compose(config: StackConfig, args: string[], options: { quiet?: boolean } = {}): Promise<string> {
  assertThrowawayStack(config);
  const full = ["compose", "-p", config.project, ...config.composeFiles.flatMap((f) => ["-f", f]), ...args];
  log.info("docker", { args: full.join(" ") });
  const startedAt = Date.now();
  // docker inherits this process's environment, aimed at the test stack (its credentials and ports).
  applyStackEnv(config);
  return new Promise((resolvePromise, reject) => {
    const child = spawn("docker", full, { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (!options.quiet) process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (!options.quiet) process.stderr.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      if (code === 0) {
        log.info("docker compose finished", { command: args[0], seconds });
        resolvePromise(out);
      } else {
        log.error("docker compose failed", { command: args[0], code, seconds });
        reject(new Error(`docker compose ${args.join(" ")} exited with ${code}`));
      }
    });
  });
}

/** True when the test project's api container is running. */
export function isRunning(config: StackConfig): boolean {
  assertThrowawayStack(config);
  applyStackEnv(config);
  const result = spawnSync("docker", ["compose", "-p", config.project, ...config.composeFiles.flatMap((f) => ["-f", f]), "ps", "--status", "running", "--services"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const services = result.status === 0 ? result.stdout.split(/\r?\n/).filter(Boolean) : [];
  log.info("test stack status", { project: config.project, running: services.join(",") || "nothing" });
  return services.includes("api");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits until the API is healthy with the expected workers, and the UI serves its page and forwards /api. */
export async function waitHealthy(config: StackConfig, workers = STACK_WORKERS, timeoutMs = 120_000): Promise<void> {
  const startedAt = Date.now();
  let last = "";
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const health = await fetch(`${config.urls.api}/health`);
      const body = (await health.json()) as { status?: string; queue?: { workers?: { count?: number } } };
      const count = body.queue?.workers?.count ?? 0;
      last = `api ${health.status} ${body.status}, ${count} worker(s)`;
      if (health.ok && count >= workers) {
        const page = await fetch(`${config.urls.ui}/`);
        const forwarded = await fetch(`${config.urls.ui}/api/health`);
        last += `; ui ${page.status}, ui /api/health ${forwarded.status}`;
        if (page.ok && forwarded.ok) {
          log.info("test stack healthy", { seconds: ((Date.now() - startedAt) / 1000).toFixed(1), detail: last });
          return;
        }
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(1000);
  }
  throw new Error(`[test-stack] not healthy after ${timeoutMs / 1000} s: ${last}`);
}

/**
 * Builds the images from the working tree and starts the stack, or reuses it
 * when it already runs (its saved credentials). Returns the settings with
 * credentials, for the tests' environment.
 */
export async function up(): Promise<StackConfig> {
  let config = stackConfig();
  assertThrowawayStack(config);
  if (isRunning(config) && hasCredentials(config)) {
    log.info("the test stack is already running: reusing it", { project: config.project, api: config.urls.api });
    await waitHealthy(config);
    return config;
  }
  const { credentials, source } = newCredentials();
  config = stackConfig(process.env, credentials);
  log.info("starting the test stack", { project: config.project, realStackProject: REAL_PROJECT, credentials: source, workers: STACK_WORKERS, ...config.urls });
  saveState(config);
  // --force-recreate: a stopped or half-started stack from an earlier run never mixes old containers in.
  await compose(config, ["up", "-d", "--build", "--force-recreate", "--remove-orphans", "--wait", "--wait-timeout", "300", "--scale", `worker=${STACK_WORKERS}`]);
  await waitHealthy(config);
  return config;
}

/** Stops the stack and deletes its data (its tmpfs and anonymous volumes go with the containers). */
export async function down(): Promise<void> {
  const config = stackConfig();
  log.info("stopping the test stack and deleting its data", { project: config.project });
  await compose(config, ["down", "-v", "--remove-orphans", "--timeout", "5"]);
  clearState();
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "up") {
    const config = await up();
    console.log(`\nThe test stack is up (project ${config.project}): API ${config.urls.api}, UI ${config.urls.ui}, test site ${config.urls.site}.`);
    console.log("Its credentials are in .test-stack/stack.json (git-ignored) while it runs. Stop it with: npm run test:stack:down");
  } else if (command === "down") {
    await down();
  } else if (command === "status") {
    const config = stackConfig();
    assertThrowawayStack(config);
    console.log(isRunning(config) ? `running: project ${config.project}, API ${config.urls.api}, UI ${config.urls.ui}` : `not running (project ${config.project})`);
  } else {
    console.error("usage: tsx test/stack/stack.ts up|down|status");
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    log.error("test stack command failed", { error });
    process.exitCode = 1;
  });
}
