/**
 * What a question asks about, read from its words (pure; ADR-026, point 3,
 * Jihad's call Dec 8):
 *
 *   1. the universities it names: a question that names exactly one is
 *      searched in that university only (rag/answer.ts);
 *   2. its multi-word terms ("data structures", "CPSC 3700", "Ozan Erat"):
 *      the keyword search matches them as phrases first (rag/retrieve.ts).
 *
 * Why (report failure case 1, measured Dec 8): "Which AUB programs require
 * a course in data structures?" was refused because its keyword query was
 * every word joined by OR, and "program", "course" and "require" are in
 * thousands of chunks, so the three AUB chunks that say "data structures"
 * ranked #1,216 and lower. Searched as a phrase, in AUB only, they rank #1
 * to #3. Pairing every two neighbouring words was measured too and doesn't
 * work ("programs require" is in most AUB chunks), so the catalog's generic
 * words are taken out first.
 */

const SITE_NAMES: ReadonlyArray<{ site: string; pattern: RegExp }> = [
  { site: "aub", pattern: /\b(?:AUB|American University of Beirut)\b/i },
  { site: "stanford", pattern: /\bStanford\b/i },
  { site: "yale", pattern: /\bYale\b/i },
];

/** The indexed universities a question names, in a fixed order. */
export function namedSites(question: string): string[] {
  return SITE_NAMES.filter(({ pattern }) => pattern.test(question)).map(({ site }) => site);
}

/** Words that name a university: they choose the site (above), never a term. */
const UNIVERSITY_WORDS = new Set(["aub", "american", "university", "beirut", "yale", "stanford"]);

/** Small words allowed inside a term ("Structures and Programming"), never at its ends. */
const SMALL_WORDS = new Set(["a", "an", "the", "of", "in", "and", "or", "for", "to", "on", "with", "at", "by", "from"]);

/**
 * Words of the question itself or of any catalog ("which", "course",
 * "require"): in almost every chunk, so a phrase built on them finds
 * everything. They end a term.
 */
const GENERIC_WORDS = new Set([
  ..."what which who whom whose how many much when where why does do did is are was were be been can could should must will would i me my we our you your it its there this that these those all any each every both also some".split(" "),
  ..."list name names called call give show tell".split(" "),
  ..."course courses program programs programme programmes require requires required requirement requirements prerequisite prerequisites".split(" "),
  ..."take takes taken taking teach teaches taught teaching offer offers offered student students credit credits unit units".split(" "),
  ..."universities topic topics cover covers covering complete completed before after first then turn chain lead leads count counts focus differ".split(" "),
]);

interface Token {
  word: string;
  start: number;
  end: number;
}

/** Words with their places; a possessive "'s" is not part of the word. */
function tokens(text: string): Token[] {
  return [...text.matchAll(/[\p{L}\p{N}&]+(?:['’]s\b)?/gu)].map((m) => {
    const word = m[0].replace(/['’]s$/, "");
    return { word, start: m.index, end: m.index + word.length };
  });
}

/**
 * The question's multi-word terms, as phrases for Postgres
 * (phraseto_tsquery): each pair of neighbouring content words, with the small
 * words between them kept ("Structures and Programming"). Punctuation, a
 * generic word or a university's name ends a term. A question with no two
 * content words side by side has no term, and is searched as before.
 */
export function phraseTerms(question: string): string[] {
  const all = tokens(question);
  const terms: string[] = [];
  let previous: Token | null = null; // the last content word of the current term
  for (let i = 0; i < all.length; i++) {
    const token = all[i]!;
    const lower = token.word.toLowerCase();
    const before = i > 0 ? question.slice(all[i - 1]!.end, token.start) : "";
    if (/[,.;:?!()"[\]]/.test(before)) previous = null;
    if (UNIVERSITY_WORDS.has(lower) || GENERIC_WORDS.has(lower)) {
      previous = null;
      continue;
    }
    if (SMALL_WORDS.has(lower)) continue;
    if (previous) terms.push(question.slice(previous.start, token.end));
    previous = token;
  }
  return [...new Set(terms)];
}
