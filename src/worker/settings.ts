/**
 * The worker's queue settings, from the environment (house style: config from env).
 *
 *   WORKER_CONCURRENCY        jobs one worker runs at once (default 4)
 *   WORKER_LOCK_MS            how long taking a job locks it; renewed every half of it (default 30000)
 *   WORKER_STALLED_CHECK_MS   how often the workers look for jobs whose lock ran out (default 15000,
 *                             or half the lock when only the lock is set)
 *
 * The defaults are the production choice (report notes §3: a 30 s lock leaves
 * room for a busy event loop and brings a dead worker's jobs back in under a
 * minute). The throwaway test stack sets a short lock so the kill test
 * (prove:kill in `npm run test:e2e`) recovers in seconds instead of ~45 s.
 */
export interface WorkerSettings {
  concurrency: number;
  lockMs: number;
  stalledCheckMs: number;
  /** A job may stall this often; one more and it fails for good. */
  maxStalled: number;
}

export const DEFAULT_WORKER_SETTINGS: WorkerSettings = { concurrency: 4, lockMs: 30_000, stalledCheckMs: 15_000, maxStalled: 2 };

/** Below this a lock can't be renewed reliably (BullMQ renews at half the lock). */
const MIN_LOCK_MS = 1_000;

export function workerSettings(env: NodeJS.ProcessEnv = process.env): WorkerSettings {
  const concurrency = positiveInt(env, "WORKER_CONCURRENCY") ?? DEFAULT_WORKER_SETTINGS.concurrency;
  const lockMs = positiveInt(env, "WORKER_LOCK_MS") ?? DEFAULT_WORKER_SETTINGS.lockMs;
  if (lockMs < MIN_LOCK_MS) throw new Error(`WORKER_LOCK_MS must be at least ${MIN_LOCK_MS} (got ${lockMs})`);
  const lockSet = env.WORKER_LOCK_MS !== undefined && env.WORKER_LOCK_MS !== "";
  const stalledCheckMs = positiveInt(env, "WORKER_STALLED_CHECK_MS") ?? (lockSet ? Math.floor(lockMs / 2) : DEFAULT_WORKER_SETTINGS.stalledCheckMs);
  return { concurrency, lockMs, stalledCheckMs, maxStalled: DEFAULT_WORKER_SETTINGS.maxStalled };
}

function positiveInt(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number (got "${raw}")`);
  return value;
}

/**
 * Phase 2: model jobs one worker runs at once (MODEL_WORKER_CONCURRENCY,
 * default 2). Kept apart from the crawl settings: a model job mostly waits on
 * the provider, and two per worker keeps four workers under the paid tier's
 * request limits.
 */
export function modelWorkerConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env, "MODEL_WORKER_CONCURRENCY") ?? 2;
}
