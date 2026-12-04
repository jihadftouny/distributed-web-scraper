import { describe, expect, it } from "vitest";

import { workerName } from "./queueStatus.js";

describe("workerName: a worker's name from its Redis connection's name", () => {
  it("BullMQ names a worker's connection after the queue, then ':w:' and the worker", () => {
    expect(workerName("bull:Y3Jhd2w=:w:4f2c9e1a7b3d")).toBe("4f2c9e1a7b3d");
  });

  it("a worker given no name keeps the connection's name", () => {
    expect(workerName("bull:Y3Jhd2w=")).toBe("bull:Y3Jhd2w=");
  });
});
