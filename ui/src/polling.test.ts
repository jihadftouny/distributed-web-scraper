import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POLL_INTERVAL_MS, startPolling } from "./polling";

/**
 * The polling loop behind usePolling() (ADR-015), on fake timers: the hook's
 * cleanup is the stop() returned here.
 */
describe("startPolling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks at once, then every 5 seconds", async () => {
    const task = vi.fn(async () => {});
    const stop = startPolling(task);
    expect(task).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(task).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * POLL_INTERVAL_MS);
    expect(task).toHaveBeenCalledTimes(4);
    stop();
  });

  it("the cleanup: stop() aborts the request in flight and nothing runs after it", async () => {
    const signals: AbortSignal[] = [];
    const task = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<void>(() => {}); // an answer that never comes
    });
    const stop = startPolling(task);
    expect(signals[0]!.aborted).toBe(false);

    stop();
    expect(signals[0]!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * POLL_INTERVAL_MS);
    expect(task).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0); // the interval is gone, not just ignored
  });

  it("skips a tick while the last run is still going: a slow API never piles up requests", async () => {
    let finish: () => void = () => {};
    const task = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const stop = startPolling(task);
    await vi.advanceTimersByTimeAsync(3 * POLL_INTERVAL_MS);
    expect(task).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(task).toHaveBeenCalledTimes(2);
    stop();
  });

  it("a run that throws is logged and the loop keeps going", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const task = vi.fn(async () => {
      throw new Error("boom");
    });
    const stop = startPolling(task);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(task).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('[polling] a polling run threw error="boom"'));
    stop();
    error.mockRestore();
  });
});
