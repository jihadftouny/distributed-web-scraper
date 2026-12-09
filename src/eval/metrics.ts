import type { Grade } from "./judge.js";

/**
 * The Part B metrics (pure), per category:
 *   recallAt5     share of answerable questions with an expected URL among the first 5 sources;
 *   right, partly, wrong   the judge's grades;
 *   correctness   right = 1, partly right = 0.5, wrong = 0, averaged;
 *   refused       share of the category refused (for "unanswerable", the higher the better;
 *                 for the others, every refusal is a miss).
 */

export interface EvalRow {
  id: string;
  category: string;
  question: string;
  expected: string;
  answer: string;
  refused: boolean;
  citedUrls: string[];
  top5: string[];
  /** null for unanswerable questions (no source to find). */
  recallAt5: boolean | null;
  grade: Grade | null;
  judgeReason: string;
  askCostUsd: number;
  /** The re-ranking call's share of askCostUsd (bonus 1, RERANK=gemini); absent when off. */
  rerankCostUsd?: number;
  judgeCostUsd: number;
  facts: number;
  ms: number;
}

/** A URL compared the way two catalog links mean the same page: case and a trailing slash ignored. */
const same = (url: string) => url.trim().toLowerCase().replace(/\/+$/, "");

export function recallAt(k: number, retrieved: string[], expected: string[]): boolean {
  const want = new Set(expected.map(same));
  return retrieved.slice(0, k).some((u) => want.has(same(u)));
}

export interface CategorySummary {
  category: string;
  questions: number;
  recallAt5: string;
  right: number;
  partly: number;
  wrong: number;
  correctness: string;
  refused: string;
}

const pct = (n: number, d: number) => (d === 0 ? "n/a" : `${Math.round((100 * n) / d)}%`);

export function summarize(rows: EvalRow[]): CategorySummary[] {
  const categories = [...new Set(rows.map((r) => r.category)), "all"];
  return categories.map((category) => {
    const of = category === "all" ? rows : rows.filter((r) => r.category === category);
    const answerable = of.filter((r) => r.recallAt5 !== null);
    const graded = of.filter((r) => r.grade !== null);
    const score = graded.reduce((n, r) => n + (r.grade === "right" ? 1 : r.grade === "partly_right" ? 0.5 : 0), 0);
    return {
      category,
      questions: of.length,
      recallAt5: pct(answerable.filter((r) => r.recallAt5).length, answerable.length),
      right: graded.filter((r) => r.grade === "right").length,
      partly: graded.filter((r) => r.grade === "partly_right").length,
      wrong: graded.filter((r) => r.grade === "wrong").length,
      correctness: graded.length === 0 ? "n/a" : `${Math.round((100 * score) / graded.length)}%`,
      refused: pct(of.filter((r) => r.refused).length, of.length),
    };
  });
}
