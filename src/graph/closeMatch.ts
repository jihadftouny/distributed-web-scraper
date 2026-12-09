/**
 * Decision C6 (Jihad, Dec 9, 2026: "go with switching to close match and
 * validate first as it might cause issues elsewhere... my concern is fixing
 * here and then breaking there"): the rule for the model's supporting
 * sentence ("span"), set by GRAPH_SPAN_MATCH.
 *
 *   exact: the span is in the chunk word for word, after lowercasing and
 *     collapsing spaces (the rule the graph was built with on Dec 8).
 *   close (the default since Dec 9, ADR-033): lowercase both texts, turn "..." and every character that isn't a
 *     letter or digit into a space (so a table's "|" separators are ignored),
 *     split into words; split the chunk into sentences (at line breaks and
 *     after . ! ? ; : followed by a space). The span passes when at least 80%
 *     of its words (repeats counted) are words of ONE sentence of the chunk.
 *     That sentence, as the page writes it, becomes the evidence's span, so
 *     every fact still shows a real sentence from the page.
 *
 * The rule measured on Dec 9 (eval/results/c6-close-match-2026-12-09.md):
 * 1,617 of the 1,955 stored sentence-mismatch rejections pass it. Kept on
 * because the measurement said so (ADR-033): GraphRAG 80% and 78% with the
 * admitted facts against 78% and 75% without, no category lower. Pure.
 */

export type SpanMatch = "exact" | "close";

export const CLOSE_MATCH_SHARE = 0.8;

/** GRAPH_SPAN_MATCH (pure): exact unless "close" is asked for (ADR-033: switched off Dec 9, no measurable gain). */
export function spanMatchMode(raw: string | undefined): SpanMatch {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "exact") return "exact";
  if (value === "close") return "close";
  throw new Error(`GRAPH_SPAN_MATCH is exact or close, not "${raw}"`);
}

const squash = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/** Words for the close rule: lower case, "..." and anything not a letter or digit become spaces. */
export function closeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/\.\.\.|…/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter((w) => w !== "");
}

/** The chunk's sentences: split at line breaks and after . ! ? ; : followed by a space. */
export function sentencesOf(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?;:])\s+/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

export interface SpanCheck {
  ok: boolean;
  /** exact: found word for word; close: passed only by the close rule. */
  how?: "exact" | "close";
  /** close: the chunk's sentence that matched (the evidence's span), and the share of the span's words in it. */
  sentence?: string;
  share?: number;
}

/** Checks a span against a chunk by the given rule (pure). The exact rule is always tried first. */
export function checkSpan(span: string, chunkText: string, mode: SpanMatch): SpanCheck {
  if (squash(chunkText).includes(squash(span))) return { ok: true, how: "exact" };
  if (mode === "exact") return { ok: false };
  const words = closeWords(span);
  if (words.length === 0) return { ok: false };
  let best: { sentence: string; share: number } | null = null;
  for (const sentence of sentencesOf(chunkText)) {
    const have = new Set(closeWords(sentence));
    const share = words.filter((w) => have.has(w)).length / words.length;
    if (!best || share > best.share) best = { sentence, share };
  }
  if (best && best.share >= CLOSE_MATCH_SHARE) return { ok: true, how: "close", sentence: best.sentence, share: best.share };
  return { ok: false, ...(best ? { share: best.share } : {}) };
}
