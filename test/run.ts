import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";

import { createLogger, setLogLevel } from "../src/shared/logger.js";
import { applyStackEnv, REPO_ROOT, type StackConfig } from "./stack/config.js";
import { down, up } from "./stack/stack.js";

/**
 * Runs test layers in order, stops at the first failure, and prints a summary
 * table with each layer's tests, duration and time target (docs/testing.md).
 *
 *   npm run verify          lint, typecheck, build, unit, ui, integration, smoke, e2e
 *   npm run test:smoke      smoke          (starts the throwaway test stack, stops it after)
 *   npm run test:e2e        e2e            (the same)
 *   npm run test:e2e:full   e2e-full       (the proofs at their full sizes; slower, opt-in)
 *   tsx test/run.ts unit integration ...   any layers, in the order given
 *
 * The smoke and e2e layers run against the throwaway stack (docker-compose.test.yml),
 * started before the first of them (or reused when it already runs) and taken
 * down with its data at the end, failure or not, unless KEEP_STACK=1.
 * Integration runs with REQUIRE_INTEGRATION=1: a missing Postgres, Redis or
 * browser fails the layer instead of skipping its tests.
 * Every command inherits this process's environment; a layer's own variables
 * are set on it for that layer only. Each layer's full output also goes to
 * test-results/logs/<layer>.log.
 */
const log = createLogger("verify");
setLogLevel("info");

interface Layer {
  name: string;
  what: string;
  commands: string[];
  /** Runs against the throwaway stack. */
  stack?: boolean;
  /** Seconds; the owner's target on this laptop (stack start excluded). */
  targetS?: number;
  /** Variables set for this layer only. */
  vars?: Record<string, string>;
}

const VITEST = "node node_modules/vitest/vitest.mjs run";
const PLAYWRIGHT = "node node_modules/playwright/cli.js test -c test/e2e/playwright.config.ts";
const LAYERS: Record<string, Layer> = {
  lint: { name: "lint", what: "eslint, the crawler/API and the UI", commands: ["node node_modules/eslint/bin/eslint.js .", "npm --prefix ui run lint"] },
  typecheck: { name: "typecheck", what: "tsc over src/ and every test file", commands: ["node node_modules/typescript/bin/tsc -p tsconfig.typecheck.json"] },
  build: { name: "build", what: "dist/ and the UI's bundle", commands: ["npm run build", "npm --prefix ui run build"] },
  unit: { name: "unit", what: "pure tests, no services", commands: [`${VITEST} --project unit`], targetS: 30 },
  ui: { name: "ui", what: "the UI package's tests", commands: ["npm --prefix ui test"], targetS: 30 },
  integration: {
    name: "integration",
    what: "real Postgres (scraper_test) and Redis (db 15), the browser",
    commands: [`${VITEST} --project integration`],
    targetS: 120,
    vars: { REQUIRE_INTEGRATION: "1" },
  },
  smoke: { name: "smoke", what: "the throwaway stack: health, logins, every endpoint, a tiny crawl", commands: [`${VITEST} --config test/smoke/vitest.config.ts`], stack: true, targetS: 120 },
  e2e: { name: "e2e", what: "Playwright: the UI flows and the brief's proofs", commands: [PLAYWRIGHT], stack: true, targetS: 300 },
  "e2e-full": { name: "e2e-full", what: "the e2e layer with the proofs at their full sizes", commands: [PLAYWRIGHT], stack: true, vars: { E2E_FULL: "1" } },
};
const VERIFY = ["lint", "typecheck", "build", "unit", "ui", "integration", "smoke", "e2e"];

interface Row {
  layer: string;
  ok: boolean | null;
  tests: string;
  seconds: number;
  target: string;
}

const LOG_DIR = join(REPO_ROOT, "test-results", "logs");

/** Runs one shell command (it inherits this process's environment), its output to the console and to the layer's log. */
function run(command: string, logFile: NodeJS.WritableStream): Promise<{ code: number; output: string }> {
  log.info("command", { command });
  logFile.write(`\n$ ${command}\n`);
  return new Promise((resolve) => {
    const child = spawn(command, { cwd: REPO_ROOT, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const take = (chunk: Buffer, stream: NodeJS.WriteStream) => {
      output += chunk.toString();
      stream.write(chunk);
      logFile.write(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => take(chunk, process.stdout));
    child.stderr.on("data", (chunk: Buffer) => take(chunk, process.stderr));
    child.on("error", (error) => {
      output += String(error);
      resolve({ code: 1, output });
    });
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

// eslint-disable-next-line no-control-regex
const plainText = (output: string): string => output.replace(/\x1b\[[0-9;]*m/g, "");

/** "79 passed" from vitest's summary, or "28 passed" from Playwright's. */
function testCounts(output: string): string {
  const plain = plainText(output);
  const vitest = [...plain.matchAll(/^\s*Tests\s+(.*?)\s*\((\d+)\)\s*$/gm)].map((m) => m[1]!);
  if (vitest.length > 0) return vitest.join(" + ");
  return [...plain.matchAll(/^\s*(\d+) (passed|failed|flaky|skipped|did not run)\b/gm)].map((m) => `${m[1]} ${m[2]}`).join(", ");
}

function table(rows: Row[]): string {
  const head = ["layer", "result", "tests", "time", "target"];
  const body = rows.map((r) => [r.layer, r.ok === null ? "-" : r.ok ? "PASS" : "FAIL", r.tests || "-", `${r.seconds.toFixed(1)} s`, r.target]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...body.map(line)].join("\n");
}

/**
 * A known race in vitest's worker pool (vitest 3.2 forks, tinypool 1.1) on
 * this Windows laptop: about one run in ten, a test worker's IPC channel is
 * already closed when the main process forwards it a message, and the run
 * stops with "Unhandled Rejection: Channel closed" (ERR_IPC_CHANNEL_CLOSED)
 * although no test failed. It isn't tied to any test file (bisected Dec 3:
 * it happens without the browser test, without the rate-limit test, with
 * files one at a time, without isolation and without console interception;
 * the threads pool crashes instead). Only that exact signature, with no
 * failed test in the output, earns one rerun, logged and shown in the table.
 */
function isVitestIpcRace(output: string): boolean {
  const plain = plainText(output);
  const testFailed = /^\s*Tests\s+\d+ failed/m.test(plain) || /^\s*(×|FAIL)\s/m.test(plain);
  return plain.includes("ERR_IPC_CHANNEL_CLOSED") && !testFailed;
}

async function runLayer(layer: Layer): Promise<Row> {
  const logFile = createWriteStream(join(LOG_DIR, `${layer.name}.log`));
  const saved = Object.fromEntries(Object.keys(layer.vars ?? {}).map((k) => [k, process.env[k]]));
  Object.assign(process.env, layer.vars ?? {});
  log.info("layer starting", { layer: layer.name, what: layer.what, ...(layer.vars ?? {}) });
  const startedAt = Date.now();
  let ok = true;
  let output = "";
  let reruns = 0;
  try {
    for (const command of layer.commands) {
      let result = await run(command, logFile);
      if (result.code !== 0 && isVitestIpcRace(result.output)) {
        reruns++;
        log.warn("vitest's worker pool lost a worker's IPC channel (ERR_IPC_CHANNEL_CLOSED) and no test failed: a known vitest race on Windows; running the command once more", { layer: layer.name, command });
        result = await run(command, logFile);
      }
      output += result.output;
      if (result.code !== 0) {
        ok = false;
        log.error("command failed", { layer: layer.name, command, code: result.code });
        break;
      }
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    logFile.end();
  }
  const seconds = (Date.now() - startedAt) / 1000;
  const target = layer.targetS ? `< ${layer.targetS} s ${seconds <= layer.targetS ? "(met)" : "(MISSED)"}` : "";
  log[ok ? "info" : "error"]("layer finished", { layer: layer.name, ok, seconds: seconds.toFixed(1) });
  const tests = testCounts(output) + (reruns > 0 ? ` (rerun ${reruns}x: vitest IPC race)` : "");
  return { layer: layer.name, ok, tests, seconds, target };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const names = args.length === 0 || args.includes("verify") ? VERIFY : args;
  const unknown = names.filter((n) => !LAYERS[n]);
  if (unknown.length > 0) throw new Error(`unknown layer(s): ${unknown.join(", ")}; known: ${Object.keys(LAYERS).join(", ")}, verify`);
  const layers = names.map((n) => LAYERS[n]!);
  const lastStackLayer = layers.map((l) => Boolean(l.stack)).lastIndexOf(true);
  const keepStack = process.env.KEEP_STACK === "1";
  process.env.FORCE_COLOR ??= "1";
  mkdirSync(LOG_DIR, { recursive: true });
  log.info("layers to run", { layers: names.join(" "), keepStack, logs: LOG_DIR });

  const rows: Row[] = [];
  let stack: StackConfig | null = null;
  let failed = false;
  try {
    for (const [index, layer] of layers.entries()) {
      if (layer.stack && !stack) {
        const startedAt = Date.now();
        try {
          stack = await up();
          applyStackEnv(stack);
          rows.push({ layer: "(stack start)", ok: true, tests: "", seconds: (Date.now() - startedAt) / 1000, target: "not counted" });
        } catch (error) {
          rows.push({ layer: "(stack start)", ok: false, tests: "", seconds: (Date.now() - startedAt) / 1000, target: "not counted" });
          log.error("the test stack didn't start", { error });
          failed = true;
          break;
        }
      }
      const row = await runLayer(layer);
      rows.push(row);
      if (!row.ok) {
        failed = true;
        break;
      }
      if (index === lastStackLayer && stack && !keepStack) {
        await down();
        stack = null;
      }
    }
  } finally {
    if (stack && !keepStack) {
      await down().catch((error: unknown) => log.error("couldn't stop the test stack", { error }));
    } else if (stack) {
      log.info("KEEP_STACK=1: the test stack stays up", { project: stack.project, api: stack.urls.api, ui: stack.urls.ui, stop: "npm run test:stack:down" });
    }
  }

  for (const name of names) {
    if (!rows.some((r) => r.layer === name)) rows.push({ layer: name, ok: null, tests: "not run", seconds: 0, target: "" });
  }
  const total = rows.reduce((sum, r) => sum + r.seconds, 0);
  console.log(`\n${table(rows)}\n\n${failed ? "FAIL" : "PASS"}: ${names.join(", ")} in ${(total / 60).toFixed(1)} min. Logs: test-results/logs/`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((error: unknown) => {
  log.error("run stopped with an error", { error });
  process.exitCode = 1;
});
