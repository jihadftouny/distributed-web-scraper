import { spawn } from "node:child_process";

import { expect, test } from "playwright/test";

import { REPO_ROOT } from "../stack/config.js";

/**
 * The brief's behaviours, end to end, through the same prove:* commands the
 * usage docs (docs/usage.md) list, each asserting the PASS line it prints and its exit code.
 * They run against the throwaway stack: the global setup aimed this process's
 * environment at it (DATABASE_URL, REDIS_URL, TEST_SERVER_HOST_URL, and
 * COMPOSE_PROJECT_NAME/COMPOSE_FILE for the docker compose calls prove:kill
 * makes), and each command inherits it.
 *
 * Default sizes are small, so the layer stays fast; E2E_FULL=1
 * (npm run test:e2e:full) runs the sizes docs/usage.md and the report quote.
 * In order: rate (Redis only), versions, the AUB copy, failures, then the
 * kill (it recreates the test site and replaces a worker, so it goes last).
 */
const FULL = process.env.E2E_FULL === "1";

test.describe.configure({ mode: "serial" });

/** Runs `tsx src/cli/<file> <args>`, its output to the console and the report. */
async function prove(file: string, args: string[]): Promise<{ code: number; output: string }> {
  const command = ["node_modules/tsx/dist/cli.mjs", `src/cli/${file}`, ...args];
  console.log(`${new Date().toISOString()} INFO  [e2e] proof starting command="node ${command.join(" ")}"`);
  const startedAt = Date.now();
  const result = await new Promise<{ code: number; output: string }>((resolve) => {
    const child = spawn(process.execPath, command, { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const take = (chunk: Buffer) => {
      output += chunk.toString();
      process.stdout.write(chunk);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (error) => resolve({ code: 1, output: output + String(error) }));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
  console.log(`${new Date().toISOString()} INFO  [e2e] proof finished file=${file} code=${result.code} seconds=${((Date.now() - startedAt) / 1000).toFixed(1)}`);
  await test.info().attach(`${file} output`, { body: result.output, contentType: "text/plain" });
  return result;
}

/** The proof's verdict line, and its exit code. */
function expectPass(result: { code: number; output: string }): void {
  const verdict = /^(PASS|FAIL):.*$/m.exec(result.output)?.[0] ?? "(no PASS or FAIL line)";
  expect(verdict, "the proof's verdict").toMatch(/^PASS:/);
  expect(result.code, "the proof's exit code").toBe(0);
}

test("the shared rate limit: 8 fetchers on one Redis bucket stay under the site's limit (prove:rate)", async () => {
  const result = await prove("prove-rate-limit.ts", FULL ? [] : ["--fetchers", "8", "--gap-ms", "200", "--requests", "16"]);
  expectPass(result);
});

test("versions: an edited page gets v2, unchanged pages none, a 404 is marked removed, a re-run adds nothing (prove:versions)", async () => {
  expectPass(await prove("prove-versions.ts", []));
});

test("a document with several real versions: the AUB copy crawled 3 times with edits, 3 versions (prove:aub-copy)", async () => {
  const result = await prove("prove-aub-copy.ts", []);
  expectPass(result);
});

test("the failure scenarios: timeouts, 429 with Retry-After, an always-failing URL, a dead-letter retry (prove:failures)", async () => {
  expectPass(await prove("prove-failures.ts", []));
});

test("a worker killed mid-job: another worker takes its jobs, nothing lost or duplicated (prove:kill)", async () => {
  // Each page answers after --latency-ms, so jobs are mid-flight when the kill lands; it must stay
  // under the test stack's 1.5 s test-site timeout (docker-compose.test.yml), or every page times out.
  const args = FULL ? ["--workers", "4", "--pages", "60", "--latency-ms", "1400"] : ["--workers", "2", "--pages", "20", "--latency-ms", "1200", "--timeout-s", "90"];
  expectPass(await prove("prove-kill.ts", args));
});
