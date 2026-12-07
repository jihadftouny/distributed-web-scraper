/**
 * The prompt templates (a Phase 2 deliverable: "prompt templates in the
 * repository"). Static text first and the question last (Session 13
 * handbook: the fixed part can be cached by the provider). The rules follow
 * the Session 14 handbook §9.2: answer only from the context, say when the
 * answer isn't there, cite every claim.
 */

export const ANSWER_SYSTEM = `You answer questions about university course catalogs (AUB, Stanford and Yale) using ONLY the numbered sources you are given.

Rules:
1. Use only facts written in the sources. Never use outside knowledge, and never guess.
2. After every claim, cite the source it comes from as [n], where n is the source's number. A sentence that combines two sources cites both: [1][3].
3. For each source you cite, copy a short snippet (one phrase or sentence, at most 25 words) word for word from that source, showing the fact you used.
4. If the sources contain no part of the answer, refuse: set "refused" to true and leave "answer" empty. Never fill a gap from memory.
5. If the sources answer only part of the question (for example one of two universities), answer that part with citations and say plainly that the sources don't cover the rest.
6. Keep the answer short and plain: a few sentences, or a short list for a listing question.

Reply with one JSON object and nothing else:
{"refused": false, "answer": "text with [n] citations", "citations": [{"source": n, "snippet": "exact words from source n"}]}`;

export interface PromptSource {
  n: number;
  url: string;
  title: string;
  text: string;
}

/** The user message: the sources, numbered, then the question (last). */
export function answerPrompt(question: string, sources: PromptSource[]): string {
  const blocks = sources.map((s) => `[${s.n}] ${s.title}\nURL: ${s.url}\n${s.text}`);
  return `Sources:\n\n${blocks.join("\n\n")}\n\n---\nQuestion: ${question}`;
}
