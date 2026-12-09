import { describe, expect, it } from "vitest";

import { graphOnIndexMode, pendingThreshold } from "./pending.js";

describe("decision C3's settings", () => {
  it("GRAPH_ON_INDEX: the waiting list by default; the Dec 8 behaviour and off on request", () => {
    expect(graphOnIndexMode(undefined)).toBe("pending");
    expect(graphOnIndexMode("")).toBe("pending");
    expect(graphOnIndexMode("pending")).toBe("pending");
    expect(graphOnIndexMode("immediate")).toBe("immediate");
    expect(graphOnIndexMode("true")).toBe("immediate");
    expect(graphOnIndexMode("false")).toBe("off");
    expect(graphOnIndexMode("off")).toBe("off");
    expect(() => graphOnIndexMode("sometimes")).toThrow(/pending, immediate or off/);
  });

  it("GRAPH_PENDING_THRESHOLD: off unless a whole number of pages is given", () => {
    expect(pendingThreshold(undefined)).toBeNull();
    expect(pendingThreshold("")).toBeNull();
    expect(pendingThreshold("0")).toBeNull();
    expect(pendingThreshold("off")).toBeNull();
    expect(pendingThreshold("25")).toBe(25);
    expect(() => pendingThreshold("2.5")).toThrow(/whole number/);
    expect(() => pendingThreshold("-3")).toThrow(/whole number/);
  });
});
