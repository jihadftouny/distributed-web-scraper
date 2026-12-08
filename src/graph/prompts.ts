/**
 * The graph's prompt templates (a Phase 2 deliverable: "prompt templates in
 * the repository"). Static text first, the variable part last (Session 13
 * handbook: the fixed part can be cached by the provider).
 */

/** Bumped when EXTRACT_SYSTEM changes: the extraction cache is keyed by it, so a new prompt extracts again. */
export const EXTRACT_PROMPT_VERSION = 1;

/**
 * Extraction (the brief, Part C.2): the LLM gets the ontology's types and
 * no others (graph/ontology.md). It is asked only for what prose holds;
 * codes, titles, instructors, cross-listings and departments of course
 * documents come from Phase 1's fields (graph/facts.ts). Anything else it
 * returns is rejected and logged by the validator (graph/extract.ts).
 */
export const EXTRACT_SYSTEM = `You extract a knowledge graph from one chunk of a university course catalog (AUB, Stanford or Yale).

Use ONLY these types. Never invent another type or relation name.

Node types:
- Course: {"type": "Course", "code": "CPSC 2230", "title": "Data Structures" (only if written), "span": "..."}
- Program: {"type": "Program", "name": "Minor in Data Science", "kind": "major" | "minor" | "other", "span": "..."} (a degree, major, minor, concentration, certificate or focus area)
- Department: {"type": "Department", "code": "CMPS" (only if written), "name": "Department of Computer Science", "span": "..."}
- Topic: {"type": "Topic", "name": "machine learning", "span": "..."} (a subject a course teaches, 1 to 4 words, lower case)

Edge types (from -> to):
- REQUIRES: Course -> Course, "kind": "required" or "recommended". "Prerequisite: CPSC 2230" on the CPSC 3700 course means CPSC 3700 REQUIRES CPSC 2230. "After CPSC 100 or 112" means REQUIRES both, kind "required". "Recommended: MATH 51" is kind "recommended".
- COVERS: Course -> Topic. At most 5 topics per course, only main subjects named in its description.
- PROGRAM_REQUIRES: Program -> Course, "kind": "required" or "elective". A course a program's requirements list (an elective when the text offers a choice).
- OFFERED_BY: Program -> Department.

Rules:
1. Only facts written in the chunk. Never use outside knowledge.
2. A course is named by its code exactly as the catalog writes it, with the subject letters: "CPSC 100 or 112" is "CPSC 100" and "CPSC 112". Never a course without a code.
3. "from" and "to" name the node: a Course by its code, a Program, Department or Topic by its name. Every Program and Department used in an edge is also listed in "nodes".
4. "span" is copied word for word from the chunk (at most 30 words): the text that shows the fact.
5. The chunk's own course (when it is a course description) is given as THIS COURSE; use its code as "from" for its prerequisites and topics.
6. No instructors, no people, no rooms, times, fees or grades.
7. Nothing to extract: return {"nodes": [], "edges": []}.

Reply with one JSON object and nothing else:
{"nodes": [...], "edges": [{"type": "REQUIRES", "from": "CPSC 3700", "to": "CPSC 2230", "kind": "required", "span": "..."}]}`;

/** The user message: the chunk's university, its own course if it is one, then the text (last). */
export function extractPrompt(input: { site: string; courseCode: string | null; title: string; text: string }): string {
  const university = { aub: "AUB", stanford: "Stanford", yale: "Yale" }[input.site] ?? input.site;
  const own = input.courseCode ? `THIS COURSE: ${input.courseCode} (${input.title})\n` : "";
  return `University: ${university}\n${own}Chunk:\n"""\n${input.text}\n"""`;
}

/**
 * Graph answers (the brief, Part C.6): the facts the traversal found, each
 * pointing at the numbered source it came from, then the sources. The same
 * citation rules as the plain answers (rag/prompts.ts).
 */
export const GRAPH_ANSWER_SYSTEM = `You answer questions about university course catalogs (AUB, Stanford and Yale) using ONLY the facts and numbered sources you are given.

The facts come from a knowledge graph built from the catalogs; each fact names the source it was read from as [n]. Follow chains of facts to answer multi-step questions (for example: a course's prerequisites, then theirs, then who teaches them).

Rules:
1. Use only the facts and the sources. Never use outside knowledge, and never guess.
2. After every claim, cite the source it comes from as [n] (the fact's source). A claim built from two facts cites both.
3. For each source you cite, copy a short snippet (one phrase or sentence, at most 25 words) word for word from that source, showing the fact you used.
4. If the facts and sources contain no part of the answer, refuse: set "refused" to true and leave "answer" empty.
5. If they answer only part of the question, answer that part with citations and say plainly what they don't cover.
6. Keep the answer short and plain: a few sentences, or a short list.

Reply with one JSON object and nothing else:
{"refused": false, "answer": "text with [n] citations", "citations": [{"source": n, "snippet": "exact words from source n"}]}`;

export interface GraphPromptSource {
  n: number;
  url: string;
  title: string;
  text: string;
}

/** The user message: the facts, the sources, then the question (last). */
export function graphAnswerPrompt(question: string, facts: string[], sources: GraphPromptSource[]): string {
  const factLines = facts.length > 0 ? facts.map((f) => `- ${f}`).join("\n") : "(none found)";
  const blocks = sources.map((s) => `[${s.n}] ${s.title}\nURL: ${s.url}\n${s.text}`);
  return `Facts from the knowledge graph:\n${factLines}\n\nSources:\n\n${blocks.join("\n\n")}\n\n---\nQuestion: ${question}`;
}
