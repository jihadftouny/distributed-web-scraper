import { describe, expect, it } from "vitest";

import { PoliteDelay } from "./politeness.js";

/** A fake clock: sleeping just moves time forward, so the test runs instantly. */
function fakeClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

describe("PoliteDelay (M1 placeholder for the M2 token bucket)", () => {
  it("the first request to a host doesn't wait; the next one waits out the gap", async () => {
    const delay = new PoliteDelay(fakeClock());
    expect(await delay.waitTurn("catalog.yale.edu", 1000)).toBe(0);
    expect(await delay.waitTurn("catalog.yale.edu", 1000)).toBe(1000);
  });

  it("each host has its own gap", async () => {
    const delay = new PoliteDelay(fakeClock());
    await delay.waitTurn("catalog.yale.edu", 1000);
    expect(await delay.waitTurn("www.aub.edu", 1000)).toBe(0);
  });

  it("two callers at once get different slots, never the same one", async () => {
    // Time stands still here, so both callers ask at the same instant (t=0).
    const delay = new PoliteDelay({ now: () => 0, sleep: async () => {} });
    await delay.waitTurn("catalog.yale.edu", 1000); // takes the slot at t=0
    const waits = await Promise.all([
      delay.waitTurn("catalog.yale.edu", 1000),
      delay.waitTurn("catalog.yale.edu", 1000),
    ]);
    // The first reserved t=1000 before sleeping, so the second got t=2000.
    expect(waits).toEqual([1000, 2000]);
  });
});
