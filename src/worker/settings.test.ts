import { describe, expect, it } from "vitest";

import { DEFAULT_WORKER_SETTINGS, workerSettings } from "./settings.js";

describe("workerSettings: the worker's queue settings from the environment", () => {
  it("defaults to the production choice: 4 jobs at once, a 30 s lock, a stalled check every 15 s, 2 stalls allowed", () => {
    expect(workerSettings({})).toEqual({ concurrency: 4, lockMs: 30_000, stalledCheckMs: 15_000, maxStalled: 2 });
    expect(workerSettings({ WORKER_LOCK_MS: "", WORKER_CONCURRENCY: "" })).toEqual(DEFAULT_WORKER_SETTINGS);
  });

  it("a short lock for the test stack: the stalled check follows at half the lock unless it is set too", () => {
    expect(workerSettings({ WORKER_LOCK_MS: "4000" })).toMatchObject({ lockMs: 4_000, stalledCheckMs: 2_000 });
    expect(workerSettings({ WORKER_LOCK_MS: "4000", WORKER_STALLED_CHECK_MS: "1500" })).toMatchObject({ lockMs: 4_000, stalledCheckMs: 1_500 });
    expect(workerSettings({ WORKER_CONCURRENCY: "2" }).concurrency).toBe(2);
  });

  it("refuses a value that isn't a positive whole number, and a lock too short to renew", () => {
    expect(() => workerSettings({ WORKER_LOCK_MS: "fast" })).toThrow(/WORKER_LOCK_MS must be a positive whole number/);
    expect(() => workerSettings({ WORKER_CONCURRENCY: "0" })).toThrow(/WORKER_CONCURRENCY/);
    expect(() => workerSettings({ WORKER_STALLED_CHECK_MS: "-1" })).toThrow(/WORKER_STALLED_CHECK_MS/);
    expect(() => workerSettings({ WORKER_LOCK_MS: "500" })).toThrow(/at least 1000/);
  });
});
