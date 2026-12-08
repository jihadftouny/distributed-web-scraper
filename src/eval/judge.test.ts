import { describe, expect, it } from "vitest";

import { FakeChat } from "../models/fake.js";
import { judgeAnswer, judgePrompt, parseJudgement } from "./judge.js";
import { type EvalRow, recallAt, summarize } from "./metrics.js";

describe("the judge's reply", () => {
  it("reads the three grades", () => {
    expect(parseJudgement('{"grade":"right","reason":"both points"}')).toEqual({ grade: "right", reason: "both points" });
    expect(parseJudgement('```json\n{"grade":"partly_right","reason":"one of two"}\n```')).toEqual({ grade: "partly_right", reason: "one of two" });
  });

  it("refuses anything else: no grade invented", () => {
    expect(parseJudgement('{"grade":"mostly right"}').grade).toBeNull();
    expect(parseJudgement("Right!").grade).toBeNull();
  });
});

describe("judgeAnswer", () => {
  it("sends the question, the expected answer and the system's answer, and says when it refused", async () => {
    const judge = new FakeChat(() => '{"grade":"wrong","reason":"refused an answerable question"}', "fake-judge");
    const out = await judgeAnswer(judge, { question: "Q?", expected: "18 credits.", answer: "The sources don't contain it.", refused: true });
    expect(out).toMatchObject({ grade: "wrong", judgeModel: "fake-judge", promptVersion: 1 });
    expect(judge.requests[0]!.prompt).toContain("EXPECTED answer: 18 credits.");
    expect(judge.requests[0]!.prompt).toContain("(The system refused");
    expect(judge.requests[0]!.json).toBe(true);
  });

  it("never shows the judge the sources", () => {
    expect(judgePrompt({ question: "Q?", expected: "E", answer: "A [1]", refused: false })).toBe("Question: Q?\n\nEXPECTED answer: E\n\nSYSTEM answer: A [1]");
  });
});

describe("the Part B metrics", () => {
  const row = (category: string, grade: "right" | "partly_right" | "wrong", recallAt5: boolean | null, refused = false): EvalRow => ({
    id: "q",
    category,
    question: "",
    expected: "",
    answer: "",
    refused,
    citedUrls: [],
    top5: [],
    recallAt5,
    grade,
    judgeReason: "",
    askCostUsd: 0,
    judgeCostUsd: 0,
    facts: 0,
    ms: 0,
  });

  it("Recall@5: an expected URL among the first 5, case and a trailing slash ignored", () => {
    expect(recallAt(5, ["a", "b", "c", "d", "https://X.edu/Page/"], ["https://x.edu/page"])).toBe(true);
    expect(recallAt(5, ["a", "b", "c", "d", "e", "https://x.edu/page"], ["https://x.edu/page"])).toBe(false);
  });

  it("per category: recall over answerable questions, right = 1 and partly = 0.5, refusals as a share", () => {
    const summary = summarize([row("single_fact", "right", true), row("single_fact", "partly_right", false), row("unanswerable", "right", null, true)]);
    expect(summary.find((s) => s.category === "single_fact")).toMatchObject({ questions: 2, recallAt5: "50%", right: 1, partly: 1, correctness: "75%", refused: "0%" });
    expect(summary.find((s) => s.category === "unanswerable")).toMatchObject({ recallAt5: "n/a", refused: "100%" });
    expect(summary.at(-1)).toMatchObject({ category: "all", questions: 3 });
  });
});
