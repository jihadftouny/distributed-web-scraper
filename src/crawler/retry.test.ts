import { describe, expect, it } from "vitest";

import { FetchFailure, type RetryPolicy } from "./backoff.js";
import { runWithRetries } from "./retry.js";

const policy: RetryPolicy = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000, maxRetryAfterMs: 10_000 };

function recorder() {
  const sleeps: number[] = [];
  return { sleeps, sleep: async (ms: number) => void sleeps.push(ms), random: () => 0.999999 };
}

describe("runWithRetries", () => {
  it("retries a 503 with growing waits, then succeeds", async () => {
    const r = recorder();
    let calls = 0;
    const outcome = await runWithRetries(
      "u",
      async () => {
        calls++;
        if (calls < 3) throw new FetchFailure("u", { status: 503 }, "HTTP 503");
      },
      policy,
      r,
    );
    expect(outcome).toEqual({ ok: true, attempts: 3 });
    expect(r.sleeps).toEqual([100, 200]);
  });

  it("waits the Retry-After when the server sends one", async () => {
    const r = recorder();
    let calls = 0;
    await runWithRetries(
      "u",
      async () => {
        if (++calls === 1) throw new FetchFailure("u", { status: 429, retryAfterMs: 3000 }, "HTTP 429");
      },
      policy,
      r,
    );
    expect(r.sleeps).toEqual([3000]);
  });

  it("gives up after maxAttempts and reports why", async () => {
    const r = recorder();
    const outcome = await runWithRetries("u", async () => Promise.reject(new FetchFailure("u", { network: true }, "timeout")), policy, r);
    expect(outcome.ok).toBe(false);
    expect(outcome.attempts).toBe(3);
    expect(r.sleeps).toHaveLength(2);
  });

  it("does not retry a bug (an error that isn't a fetch failure)", async () => {
    const r = recorder();
    let calls = 0;
    const outcome = await runWithRetries(
      "u",
      async () => {
        calls++;
        throw new RangeError("bad index");
      },
      policy,
      r,
    );
    expect(calls).toBe(1);
    expect(outcome).toMatchObject({ ok: false, reason: "unexpected error" });
  });
});
