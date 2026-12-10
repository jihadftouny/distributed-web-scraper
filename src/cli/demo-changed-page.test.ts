import { describe, expect, it, vi } from "vitest";

import { demoChecks, type AskedRound } from "./demo-changed-page.js";

const round = (
  answer: string,
  versionsUsed: number[],
  refused = false,
): AskedRound => ({ answer: { answer, refused }, versionsUsed });

describe("demoChecks: a changed page updates the answer", () => {
  it("passes when the old date came from v1 and the new date from v2 only", () => {
    const checks = demoChecks(
      round("The deadline is December 20, 2026 [1].", [1]),
      round("The deadline is January 10, 2027 [1].", [2]),
    );
    expect(checks.every(([, ok]) => ok)).toBe(true);
    expect(checks).toHaveLength(5);
  });

  it("fails when the answer after the change still gives the old date", () => {
    const checks = demoChecks(
      round("December 20, 2026 [1]", [1]),
      round("December 20, 2026 [1]", [2]),
    );
    expect(checks.filter(([, ok]) => !ok).map(([what]) => what)).toEqual([
      "after the change: answered with January 10, 2027",
      "after the change: the old date is gone from the answer",
    ]);
  });

  it("fails when version 1's chunks were still searched after the change", () => {
    const checks = demoChecks(
      round("December 20, 2026 [1]", [1]),
      round("January 10, 2027 [1]", [2, 1]),
    );
    expect(checks.find(([what]) => what.includes("only version 2"))?.[1]).toBe(
      false,
    );
  });

  it("fails on a refusal", () => {
    const checks = demoChecks(
      round(
        "The sources I found don't contain the answer to this question.",
        [],
        true,
      ),
      round("January 10, 2027 [1]", [2]),
    );
    expect(checks[0]?.[1]).toBe(false);
    expect(checks[1]?.[1]).toBe(false);
  });
});

describe("sendLogsToFile: the demo's log lines go to a file, not the screen", () => {
  it("writes every level to the file and nothing to the console", async () => {
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createLogger, setLogSink } = await import("../shared/logger.js");
    const { sendLogsToFile } = await import("./demo-changed-page.js");
    const file = join(
      mkdtempSync(join(tmpdir(), "demo-log-")),
      "sub",
      "demo.log",
    );
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      sendLogsToFile(file);
      const log = createLogger("demo-changed-page");
      log.info("version indexed", { versionId: "7", chunks: 57 });
      log.warn("a warning");
      const lines = readFileSync(file, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(
        /INFO {2}\[demo-changed-page\] version indexed versionId=7 chunks=57$/,
      );
      expect(lines[1]).toMatch(/WARN {2}\[demo-changed-page\] a warning$/);
      expect(logSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      setLogSink(null);
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
