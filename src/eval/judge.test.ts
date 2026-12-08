import { describe, expect, it } from "vitest";

import { FakeChat } from "../models/fake.js";
import { judgeAnswer, judgePrompt, parseJudgement } from "./judge.js";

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
