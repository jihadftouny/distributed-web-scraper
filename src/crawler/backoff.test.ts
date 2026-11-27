import { describe, expect, it } from "vitest";

import {
  backoffDelayMs,
  decideRetry,
  isNetworkError,
  isRetryableStatus,
  parseRetryAfterMs,
  type RetryPolicy,
} from "./backoff.js";

const policy: RetryPolicy = { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 8000, maxRetryAfterMs: 60_000 };
const low = () => 0; // the random half is 0: the wait is exactly exp / 2
const high = () => 0.999999; // the random half is (almost) all of exp / 2

describe("backoffDelayMs (exponential, equal jitter)", () => {
  it("doubles with every failed attempt", () => {
    expect([1, 2, 3, 4].map((a) => backoffDelayMs(a, policy, high))).toEqual([1000, 2000, 4000, 8000]);
  });

  it("never waits less than half of the exponential step", () => {
    expect([1, 2, 3].map((a) => backoffDelayMs(a, policy, low))).toEqual([500, 1000, 2000]);
  });

  it("stops doubling at maxDelayMs", () => {
    expect(backoffDelayMs(10, policy, high)).toBe(8000);
  });

  it("is random within the range, so workers that failed together retry apart", () => {
    const waits = new Set(Array.from({ length: 50 }, () => backoffDelayMs(3, policy)));
    expect(waits.size).toBeGreaterThan(10);
    for (const w of waits) {
      expect(w).toBeGreaterThanOrEqual(2000);
      expect(w).toBeLessThanOrEqual(4000);
    }
  });
});

describe("parseRetryAfterMs", () => {
  const now = Date.parse("2026-11-29T09:00:00Z");

  it("reads seconds", () => {
    expect(parseRetryAfterMs("30", now)).toBe(30_000);
    expect(parseRetryAfterMs(" 0 ", now)).toBe(0);
  });

  it("reads an HTTP date", () => {
    expect(parseRetryAfterMs("Sun, 29 Nov 2026 09:00:45 GMT", now)).toBe(45_000);
  });

  it("a date already past means retry now", () => {
    expect(parseRetryAfterMs("Sun, 29 Nov 2026 08:00:00 GMT", now)).toBe(0);
  });

  it("missing or unreadable is null", () => {
    expect(parseRetryAfterMs(null, now)).toBeNull();
    expect(parseRetryAfterMs("", now)).toBeNull();
    expect(parseRetryAfterMs("soon", now)).toBeNull();
    expect(parseRetryAfterMs("-5", now)).toBeNull();
  });
});

describe("isRetryableStatus", () => {
  it("retries 429, 408 and 5xx; not other 4xx", () => {
    expect([429, 408, 500, 502, 503, 504].every(isRetryableStatus)).toBe(true);
    expect([200, 301, 400, 403, 404, 410].some(isRetryableStatus)).toBe(false);
  });
});

describe("decideRetry", () => {
  it("retries a 503 after the backoff", () => {
    const d = decideRetry({ status: 503 }, 1, policy, high);
    expect(d).toMatchObject({ retry: true, delayMs: 1000 });
  });

  it("waits the server's Retry-After when it is longer than the backoff", () => {
    const d = decideRetry({ status: 429, retryAfterMs: 5000 }, 1, policy, high);
    expect(d).toMatchObject({ retry: true, delayMs: 5000 });
    expect(d.reason).toMatch(/Retry-After/);
  });

  it("keeps the backoff when Retry-After is shorter", () => {
    const d = decideRetry({ status: 429, retryAfterMs: 100 }, 3, policy, high);
    expect(d).toMatchObject({ retry: true, delayMs: 4000 });
  });

  it("retries network errors", () => {
    expect(decideRetry({ network: true }, 1, policy, high).retry).toBe(true);
  });

  it("does not retry a 404", () => {
    expect(decideRetry({ status: 404 }, 1, policy).retry).toBe(false);
  });

  it("gives up after maxAttempts", () => {
    const d = decideRetry({ status: 503 }, 4, policy);
    expect(d.retry).toBe(false);
    expect(d.reason).toMatch(/after 4 attempts/);
  });

  it("gives up instead of waiting out a very long Retry-After", () => {
    const d = decideRetry({ status: 429, retryAfterMs: 3_600_000 }, 1, policy);
    expect(d.retry).toBe(false);
    expect(d.reason).toMatch(/longer than/);
  });
});

describe("isNetworkError", () => {
  it("recognises timeouts and socket errors", () => {
    const timeout = new Error("The operation was aborted due to timeout");
    timeout.name = "TimeoutError";
    expect(isNetworkError(timeout)).toBe(true);
    expect(isNetworkError(new TypeError("fetch failed"))).toBe(true);
    expect(isNetworkError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))).toBe(true);
    expect(isNetworkError(new Error("page.goto: net::ERR_CONNECTION_REFUSED"))).toBe(true);
  });

  it("does not treat programming errors as network errors", () => {
    expect(isNetworkError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isNetworkError("not an error")).toBe(false);
  });
});
