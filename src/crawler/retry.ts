import { createLogger } from "../shared/logger.js";
import { decideRetry, FetchFailure, isNetworkError, type FailureInfo, type RetryPolicy } from "./backoff.js";

const log = createLogger("retry");

/** What a failed attempt means for retrying: a fetch failure we understand, or null for anything else (a bug). */
export function failureInfoOf(error: unknown): FailureInfo | null {
  if (error instanceof FetchFailure) return error.info;
  if (isNetworkError(error)) return { network: true };
  return null;
}

export type RetryOutcome =
  | { ok: true; attempts: number }
  | { ok: false; attempts: number; reason: string; error: unknown };

/**
 * The single-process runner: try, and on a retryable failure sleep and try
 * again, as decideRetry() says. From M3 the queue runs jobs instead and
 * delays them itself; both use the same decideRetry().
 *
 * Errors that aren't fetch failures (bugs) are not retried: retrying a bug
 * only repeats it. They are logged with their stack and reported as failed.
 */
export async function runWithRetries(
  label: string,
  task: () => Promise<void>,
  policy: RetryPolicy,
  deps: { sleep?: (ms: number) => Promise<void>; random?: () => number } = {},
): Promise<RetryOutcome> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      await task();
      if (attempt > 1) log.info("succeeded after retrying", { label, attempts: attempt });
      return { ok: true, attempts: attempt };
    } catch (error) {
      const info = failureInfoOf(error);
      if (info === null) {
        log.error("unexpected error (not retried)", { label, attempt, error, stack: error instanceof Error ? error.stack : undefined });
        return { ok: false, attempts: attempt, reason: "unexpected error", error };
      }
      const decision = decideRetry(info, attempt, policy, deps.random);
      if (!decision.retry) {
        log.warn("giving up", { label, attempt, reason: decision.reason });
        return { ok: false, attempts: attempt, reason: decision.reason, error };
      }
      log.info("retrying", { label, attempt, reason: decision.reason });
      await sleep(decision.delayMs);
    }
  }
}
