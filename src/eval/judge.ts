import { z } from "zod";

import type { ChatModel, ModelUsage } from "../models/types.js";
import { createLogger } from "../shared/logger.js";

const log = createLogger("judge");

/**
 * The LLM judge (the brief, Part B: "answer correctness, graded by you or an
 * LLM judge; if you use a judge, hand-check 10 answers and report how often
 * you agreed"). ADR-026, point 4: Gemini 3.8 Flash, a different model from
 * the one that answers (Gemini 3.5 Flash-Lite), behind the same model
 * interface (models/index.ts, createJudgeModel).
 *
 * Three grades, against the question's expected answer (eval/questions.json):
 *   right         every point of the expected answer is there, nothing contradicts it;
 *   partly_right  some of it is there, or it is right but adds a wrong point;
 *   wrong         none of it, a contradiction, or a refusal of an answerable question.
 * An unanswerable question is right when refused, wrong when answered.
 *
 * The judge sees the question, the expected answer and the system's answer,
 * never the sources: it grades correctness, not retrieval (Recall@5 does that).
 */

export const GRADES = ["right", "partly_right", "wrong"] as const;
export type Grade = (typeof GRADES)[number];

/** Bumped when the prompt changes, so a grade always says which prompt gave it. */
export const JUDGE_PROMPT_VERSION = 1;

export const JUDGE_SYSTEM = `You grade answers from a question-answering system about university course catalogs (AUB, Stanford, Yale).

You get a question, the EXPECTED answer (written by a person from the catalog pages, assume it is correct and complete) and the SYSTEM's answer. Grade the system's answer against the expected answer only. Do not use outside knowledge.

Grades:
- "right": every point of the expected answer is in the system's answer (other wording is fine; extra correct detail is fine), and nothing contradicts it.
- "partly_right": some but not all points of the expected answer are there, or all are there but the answer also states something that contradicts the expected answer.
- "wrong": none of the expected points are there, the answer contradicts the expected answer, or the system refused although the expected answer exists.

When the expected answer says "Refuse", the question has no answer in the catalogs: "right" if the system refused or said the sources don't contain it, "wrong" if it gave an answer as if it were known.

Reply with one JSON object and nothing else:
{"grade": "right" | "partly_right" | "wrong", "reason": "one sentence naming the points found or missing"}`;

export interface JudgeInput {
  question: string;
  expected: string;
  answer: string;
  refused: boolean;
}

/** The user message: question, expected answer, then the system's answer (a refusal said as such). */
export function judgePrompt(input: JudgeInput): string {
  const answer = input.refused ? `(The system refused: "${input.answer}")` : input.answer;
  return `Question: ${input.question}\n\nEXPECTED answer: ${input.expected}\n\nSYSTEM answer: ${answer}`;
}

const Reply = z.object({ grade: z.enum(GRADES), reason: z.string().default("") });

export interface Judgement {
  /** null when the judge's reply wasn't valid: counted apart, never as a grade. */
  grade: Grade | null;
  reason: string;
  judgeModel: string;
  promptVersion: number;
  usage: ModelUsage;
}

/** Reads the judge's reply (pure): a grade, or null with the reason it was refused. */
export function parseJudgement(raw: string): { grade: Grade | null; reason: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    return { grade: null, reason: `the judge's reply is not JSON: ${raw.slice(0, 120)}` };
  }
  const parsed = Reply.safeParse(json);
  if (!parsed.success) return { grade: null, reason: `the judge's reply doesn't match the grade schema: ${parsed.error.issues.map((i) => i.message).join("; ")}` };
  return parsed.data;
}

/** One grade: one call to the judge model, logged with its cost. */
export async function judgeAnswer(judge: ChatModel, input: JudgeInput): Promise<Judgement> {
  const { text, usage } = await judge.generate({ system: JUDGE_SYSTEM, prompt: judgePrompt(input), json: true });
  const { grade, reason } = parseJudgement(text);
  if (grade === null) log.warn("judge reply rejected", { reason, model: judge.model });
  log.info("judged", { model: judge.model, grade: grade ?? "invalid", refused: input.refused, costUsd: usage.costUsd.toFixed(6), ms: usage.durationMs });
  return { grade, reason, judgeModel: judge.model, promptVersion: JUDGE_PROMPT_VERSION, usage };
}
