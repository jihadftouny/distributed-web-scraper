/**
 * Retry decisions as pure functions: no clock, no network, no sleeping.
 *
 * The same decisions serve two runners: the single-process CLI, which sleeps
 * and tries again (runWithRetries in retry.ts), and from M3 the job queue,
 * which delays the job instead. Only the waiting differs; what counts as
 * retryable and how long to wait is decided here, once.
 */

export interface RetryPolicy {
  /** Attempts in total, the first one included. */
  maxAttempts: number;
  /** Wait before the 2nd attempt; doubles for every attempt after that. */
  baseDelayMs: number;
  /** The doubling stops here (1 minute by default: ADR-006). */
  maxDelayMs: number;
  /** A Retry-After longer than this isn't waited out; the attempt fails instead. */
  maxRetryAfterMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  maxRetryAfterMs: 120_000,
};

/**
 * Exponential backoff with "equal jitter": the wait doubles with each attempt
 * (1 s, 2 s, 4 s...), and half of it is random.
 *
 *   exp  = min(maxDelay, base * 2^(attempt - 1))
 *   wait = exp / 2 + random(0, exp / 2)
 *
 * The random half spreads out workers that failed at the same moment, so they
 * don't all retry at the same moment and hit the site together again.
 * Rejected: "full jitter" (random between 0 and exp), which can retry almost
 * at once, rude to a site that just asked us to slow down; and no jitter,
 * which keeps failed workers in lockstep.
 *
 * @param failedAttempt the attempt that just failed, starting at 1
 * @param random a number in [0, 1); injected so tests are exact
 */
export function backoffDelayMs(failedAttempt: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, failedAttempt - 1));
  return Math.round(exp / 2 + random() * (exp / 2));
}

/**
 * The Retry-After header, in ms from `nowMs`. It comes in two forms:
 * a number of seconds ("30") or an HTTP date ("Wed, 21 Oct 2026 07:28:00 GMT").
 * Returns null when the header is missing or unreadable; 0 for a date already past.
 */
export function parseRetryAfterMs(header: string | null | undefined, nowMs: number): number | null {
  if (header === null || header === undefined) return null;
  const value = header.trim();
  if (value === "") return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // An HTTP date always has a day or month name. Without letters ("-5", "1.5")
  // it's not a date, even though Date.parse would read "-5" as the year -5.
  if (!/[a-z]/i.test(value)) return null;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - nowMs);
}

/** Why a fetch failed, in the terms the retry decision needs. */
export interface FailureInfo {
  /** HTTP status, when the server answered at all. */
  status?: number;
  /** Network-level failure: timeout, reset, refused, DNS. */
  network?: boolean;
  /** From the Retry-After header, already in ms. */
  retryAfterMs?: number | null;
}

/**
 * Statuses worth another try. The brief names 429, 503 and connection errors;
 * the other 5xx and 408 are temporary by definition too. Every other 4xx
 * (404, 403, 410...) is the page's real answer: stored as it is, not retried.
 */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export type RetryDecision =
  | { retry: true; delayMs: number; reason: string }
  | { retry: false; reason: string };

/**
 * After attempt number `failedAttempt` failed: try again, and when?
 *
 * The wait is the backoff, or the server's Retry-After if that is longer: the
 * server knows best when it can take us again. A Retry-After beyond
 * policy.maxRetryAfterMs isn't waited out (one URL shouldn't hold a worker for
 * an hour); the attempt fails, and from M4 the job lands in the dead-letter queue.
 */
export function decideRetry(
  failure: FailureInfo,
  failedAttempt: number,
  policy: RetryPolicy,
  random: () => number = Math.random,
): RetryDecision {
  const what = failure.network ? "network error" : `HTTP ${failure.status}`;
  const retryable = failure.network === true || (failure.status !== undefined && isRetryableStatus(failure.status));
  if (!retryable) return { retry: false, reason: `${what} is not retryable` };
  if (failedAttempt >= policy.maxAttempts) {
    return { retry: false, reason: `${what}; gave up after ${failedAttempt} attempts` };
  }
  const retryAfterMs = failure.retryAfterMs ?? null;
  if (retryAfterMs !== null && retryAfterMs > policy.maxRetryAfterMs) {
    return { retry: false, reason: `${what}; Retry-After of ${Math.round(retryAfterMs / 1000)} s is longer than the ${Math.round(policy.maxRetryAfterMs / 1000)} s we wait` };
  }
  const backoffMs = backoffDelayMs(failedAttempt, policy, random);
  const delayMs = Math.max(backoffMs, retryAfterMs ?? 0);
  const why = retryAfterMs !== null && retryAfterMs >= backoffMs ? "Retry-After" : "backoff";
  return { retry: true, delayMs, reason: `${what}; attempt ${failedAttempt + 1} in ${delayMs} ms (${why})` };
}

/**
 * A fetch failure the retry runner can reason about. Thrown by crawlOne() for
 * retryable answers (429, 5xx) and wrapped around network errors.
 */
export class FetchFailure extends Error {
  readonly info: FailureInfo;
  readonly url: string;

  constructor(url: string, info: FailureInfo, message: string) {
    super(message);
    this.name = "FetchFailure";
    this.url = url;
    this.info = info;
  }
}

/** fetch() and Playwright errors that mean "the network, not the page": worth retrying. */
export function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  // fetch() wraps socket errors (ECONNRESET, ECONNREFUSED, ENOTFOUND...) as
  // TypeError("fetch failed") with the cause attached.
  if (error instanceof TypeError && /fetch failed/i.test(error.message)) return true;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_\w+)$/.test(code)) return true;
  return /net::ERR_|Timeout \d+ms exceeded/i.test(error.message);
}
