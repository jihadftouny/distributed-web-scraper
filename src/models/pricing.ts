/**
 * Prices in US dollars per million tokens, paid tier, as the providers'
 * pricing pages gave them. Gemini's were read on Google's pricing page on
 * Dec 7, 2026 (https://ai.google.dev/gemini-api/docs/pricing):
 * gemini-embedding-001 $0.15 input; gemini-3.5-flash-lite $0.30 input and
 * $2.50 output (thinking included). The OpenAI and DeepSeek lines are the
 * adapters' defaults, not used tonight: check their pages before switching.
 * gemini-3.8-flash (the judge, ADR-026), read on the same page on Dec 8,
 * 2026: $0.75 input and $3.75 output through Dec 31, 2026 (an introductory
 * price; $1.50 and $7.50 from Jan 1, 2027).
 * The report quotes the page again on the day of the final run (ADR-024).
 */
export const PRICES_PER_MILLION: Readonly<Record<string, { input: number; output: number }>> = {
  "gemini-embedding-001": { input: 0.15, output: 0 },
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  "gemini-3.8-flash": { input: 0.75, output: 3.75 },
  "text-embedding-3-small": { input: 0.02, output: 0 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
  "deepseek-chat": { input: 0.28, output: 0.42 },
};

/** The cost of one call; 0 for a model with no price listed (the fake). */
export function costUsd(model: string, inputTokens: number, outputTokens: number): number {
  const price = PRICES_PER_MILLION[model];
  if (!price) return 0;
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}
