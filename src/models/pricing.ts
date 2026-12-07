/**
 * Prices in US dollars per million tokens, paid tier, as the providers'
 * pricing pages gave them. Gemini's were read on Google's pricing page on
 * Dec 7, 2026 (https://ai.google.dev/gemini-api/docs/pricing):
 * gemini-embedding-001 $0.15 input; gemini-3.5-flash-lite $0.30 input and
 * $2.50 output (thinking included). The OpenAI and DeepSeek lines are the
 * adapters' defaults, not used tonight: check their pages before switching.
 * The report quotes the page again on the day of the final run (ADR-024).
 */
export const PRICES_PER_MILLION: Readonly<Record<string, { input: number; output: number }>> = {
  "gemini-embedding-001": { input: 0.15, output: 0 },
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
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
