import type { ExportBlock, ExportDocument } from "./export.js";

/**
 * People out of the exported Stanford documents (Dec 4, 2026): Stanford's
 * terms restrict republishing, and instructors' names (and a few contact
 * emails) were the only personal data in the export. Only the export changes:
 * the database, the crawler, the API and the UI keep the documents as crawled,
 * so `contentHash` in the export is still the stored document's hash.
 *
 * Explore Courses names instructors in fixed places, all handled here:
 * - a paragraph: "Instructors: Doe, J. (PI) ; Roe, R. (TA)" (dropped);
 * - each schedule line of a list block: "... at Departmental Room with
 *   Doe, J. (PI); Roe, R. (TA) Exam Date/Time: ... Instructors: Doe, J. (PI);
 *   Roe, R. (TA) Notes: ..." (the "with <names>" and "Instructors: <names>"
 *   parts cut out, the rest kept as it was);
 * - a link per instructor to their page (/instructor/<id>) (dropped).
 * Descriptions and notes can name them too, in prose. Those mentions are
 * matched only against the names the site lists ("Doe, J." matches
 * "Jane Doe", "J. Doe", "Professor Doe", "Dr. Jane Doe", never a bare word)
 * and replaced by "the instructor(s)", so the sentence still reads. Email
 * addresses are removed, with the name attached to one.
 */

/** The sites whose export leaves people's names out (Stanford's terms restrict republishing). */
export const SITES_WITHOUT_INSTRUCTOR_NAMES: ReadonlySet<string> = new Set(["stanford"]);

/** An instructor as the site lists them: "Doe, J." is { surname: "Doe", given: "J." }. */
export interface KnownName {
  surname: string;
  given: string;
}

// One name as Explore Courses writes it: "Surname, Initial." with an optional
// role in brackets: "Doe, J. (PI)", "Rivera Example, Y. (TA)", "De Sample, G.".
// The given part is a word or an initial, then only further initials, so a
// name with no role never swallows the word after it ("Doe, J. Exam ...").
const SURNAME = String.raw`\p{L}[\p{L}\p{M}'’.-]*(?: \p{L}[\p{L}\p{M}'’.-]*){0,3}`;
const GIVEN = String.raw`\p{Lu}[\p{L}\p{M}'’-]*\.?(?:[ -]?\p{Lu}\.)*`;
const ROLE = String.raw`\(\p{Lu}{1,5}\)`;
const NAME = `${SURNAME}, ${GIVEN}(?: ${ROLE})?`;
/** One or more names, separated by ";" (with or without spaces around it). */
const NAMES = String.raw`${NAME}(?:\s*;\s*${NAME})*`;
/** A listed name's parts. */
const NAME_PARTS = new RegExp(`(${SURNAME}), (${GIVEN})(?: ${ROLE})?`, "gu");

/** "with <names>" after a meeting's time and room. A line can hold several meetings, each with its own. */
const WITH_NAMES = new RegExp(` with ${NAMES}`, "gu");
/** "Instructors: <names>" inside a schedule line. */
const INSTRUCTORS_NAMES = new RegExp(String.raw`\s*\bInstructors:\s*${NAMES}`, "gu");
/** The same, to read the names. */
const INSTRUCTORS_LIST = new RegExp(String.raw`\bInstructors:\s*(${NAMES})`, "gu");
/** A paragraph that is the course's list of instructors. */
const INSTRUCTORS_PARAGRAPH = /^\s*Instructors:/;
/** A link to an instructor's page (its text is the name, its URL their id). */
const INSTRUCTOR_PAGE = /^https?:\/\/explorecourses\.stanford\.edu\/instructor\//i;

// Prose. A person written out: "Jane Doe", "Jane Q. Doe" (a capitalised first word, a last word).
const WORD = String.raw`\p{Lu}[\p{L}\p{M}'’-]*`;
const PERSON = String.raw`${WORD}(?:\s+\p{Lu}\.)?\s+${WORD}`;
const JOIN = String.raw`(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s*&\s*)`;
/** "Instructor: Jane Doe." in a description: the label says it's a name (and the sentence ends there). */
const INSTRUCTOR_LABEL = new RegExp(String.raw`\s*\bInstructors?:\s+${PERSON}(?:${JOIN}${PERSON})*(?:\.(?=\s|$)|$)`, "gu");
/** The same, to read the names. */
const INSTRUCTOR_LABEL_NAMES = new RegExp(String.raw`\bInstructors?:\s+(${PERSON}(?:${JOIN}${PERSON})*)(?:\.(?=\s|$)|$)`, "gu");
const PERSON_PARTS = new RegExp(String.raw`(${WORD})(?:\s+\p{Lu}\.)?\s+(${WORD})`, "gu");
const EMAIL = String.raw`[\w.+-]+@[\w-]+(?:\.[\w-]+)+`;
/** A person with their email: "Jane Doe (jdoe@x.edu)", "Jane Doe at jdoe@x.edu", "Jane Doe, jdoe@x.edu". */
const PERSON_EMAIL = new RegExp(String.raw`(?<!\p{L})(${PERSON})(?:\s*\(\s*${EMAIL}\s*\)|\s+at\s+${EMAIL}|\s*,\s*${EMAIL}(?:\s*,(?=\s))?)`, "gu");
/** An email in brackets or after "at": the words around it read without it. */
const EMAIL_ASIDE = new RegExp(String.raw`\s*\(\s*${EMAIL}\s*\)|\s+at\s+${EMAIL}`, "gu");
const EMAIL_ALONE = new RegExp(EMAIL, "gu");
/** "The instructors, the instructors, are" (an appositive left after the names went) → "The instructors are". */
const APPOSITIVE = /\b(instructors?|lecturers?|professors?|teachers?),\s+the instructors?,\s*/gi;
const TITLE = String.raw`(?:Professor|Prof\.|Dr\.)\s+`;

export interface InstructorRedaction {
  document: ExportDocument;
  /** "Instructors: ..." paragraphs left out. */
  blocksDropped: number;
  /** Blocks whose text lost names or emails (the schedule lists, descriptions, notes). */
  blocksChanged: number;
  /** Links to an instructor's page, or to an email address, left out. */
  linksDropped: number;
  /** Names replaced in prose ("Jane Doe" → "the instructor"). */
  namesReplaced: number;
  /** Email addresses removed. */
  emailsRemoved: number;
}

/** One schedule line without its "with <names>" and "Instructors: <names>" parts; anything else stays as it was. */
export function removeInstructorNames(line: string): string {
  const cut = line.replace(WITH_NAMES, "").replace(INSTRUCTORS_NAMES, "");
  return cut === line ? line : cut.trim();
}

/**
 * Every instructor the documents list (pure): the "Instructors:" lists, the
 * instructor links' texts, and "Instructor: Jane Doe" in prose.
 */
export function instructorNamesIn(docs: ExportDocument[]): KnownName[] {
  const names = new Map<string, KnownName>();
  const add = (surname: string, given: string): void => {
    names.set(`${surname}, ${given}`, { surname, given });
  };
  const addListed = (list: string): void => {
    for (const m of list.matchAll(NAME_PARTS)) add(m[1]!, m[2]!);
  };
  for (const doc of docs) {
    for (const block of doc.blocks) {
      for (const m of block.text.matchAll(INSTRUCTORS_LIST)) addListed(m[1]!);
      for (const m of block.text.matchAll(INSTRUCTOR_LABEL_NAMES)) for (const p of m[1]!.matchAll(PERSON_PARTS)) add(p[2]!, `${p[1]![0]}.`);
    }
    for (const link of doc.links) if (INSTRUCTOR_PAGE.test(link.targetUrl)) addListed(link.text);
  }
  return [...names.values()];
}

/** Prose rules for a set of names, compiled once per export run. */
export interface NameMatcher {
  /** A run of mentions ("Jane Doe, John Roe (founder of X) and Prof. Moe"). */
  run: RegExp;
  mention: RegExp;
  /** "(Roe, Jr. & Doe)": a citation naming a listed surname. */
  surname: RegExp;
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function nameMatcher(names: KnownName[]): NameMatcher | null {
  if (names.length === 0) return null;
  const forms = names.flatMap(({ surname, given }) => {
    const s = escape(surname);
    const initial = escape(given[0]!);
    return [
      `${initial}[\\p{L}\\p{M}'’-]*\\.?\\s+(?:\\p{Lu}\\.\\s+)?${s}`, // Jane Doe, J. Doe, Jane Q. Doe
      `${s},\\s*${escape(given)}(?:\\s*${ROLE})?`, // Doe, J. (PI)
    ];
  });
  const surnames = [...new Set(names.map((n) => escape(n.surname)))].join("|");
  const mention = String.raw`(?<!\p{L})(?:(?:${TITLE})?(?:${forms.join("|")})|${TITLE}(?:${surnames}))(?!\p{L})`;
  const withBio = String.raw`${mention}(?:\s+\([^()]{1,120}\))?`;
  return {
    run: new RegExp(`${withBio}(?:${JOIN}${withBio})*`, "gu"),
    mention: new RegExp(mention, "gu"),
    surname: new RegExp(String.raw`(?<!\p{L})(?:${surnames})(?!\p{L})`, "u"),
  };
}

/** "(Roe, Jr. & Doe)": names only, more than one, so dropping it loses no other meaning. */
const CITATION = /^\p{Lu}[\p{L}'’.-]*(?:,?\s+(?:Jr\.|Sr\.|&|and|et al\.|\p{Lu}[\p{L}'’.-]*))*$/u;

function startsSentence(text: string, offset: number): boolean {
  return /(?:^|[.!?:]\s+)$/.test(text.slice(0, offset));
}

function capitalisedAt(text: string, offset: number, words: string): string {
  return startsSentence(text, offset) ? words[0]!.toUpperCase() + words.slice(1) : words;
}

/**
 * Prose without people (pure): emails (and the name attached to one) out,
 * "Instructor: Jane Doe." out, listed instructors written out replaced by
 * "the instructor(s)", citations naming one dropped.
 */
export function removeNamesFromProse(text: string, matcher: NameMatcher | null): { text: string; names: number; emails: number } {
  let names = 0;
  let emails = 0;
  let out = text.replace(PERSON_EMAIL, (_all, person: string, offset: number, whole: string) => {
    emails++;
    names++;
    const listed = matcher !== null && new RegExp(`^${matcher.mention.source}$`, "u").test(person);
    return capitalisedAt(whole, offset, listed ? "the instructor" : "the course staff");
  });
  out = out.replace(EMAIL_ASIDE, () => (emails++, ""));
  out = out.replace(EMAIL_ALONE, (_all, offset: number, whole: string) => (emails++, capitalisedAt(whole, offset, "the course staff")));
  out = out.replace(INSTRUCTOR_LABEL, () => (names++, ""));
  if (matcher) {
    out = out.replace(matcher.run, (run: string, offset: number, whole: string) => {
      const count = run.match(matcher.mention)?.length ?? 1;
      names += count;
      return capitalisedAt(whole, offset, count > 1 ? "the instructors" : "the instructor");
    });
    out = out.replace(/\s*\(([^()]{1,120})\)/g, (all, inside: string) => {
      const cites = CITATION.test(inside) && /&|\band\b|et al\./.test(inside) && matcher.surname.test(inside);
      if (cites) names++;
      return cites ? "" : all;
    });
  }
  out = out.replace(APPOSITIVE, "$1 ");
  return { text: out === text ? text : out.trim(), names, emails };
}

/**
 * One stored block's text without people (pure): null when the block is an
 * "Instructors:" paragraph (dropped whole); otherwise its lines, a schedule
 * list's names cut out, and the prose rules applied. Used by the export, the
 * indexer and the database dump, so the three can't disagree.
 */
export function redactBlockText(type: string, text: string, matcher: NameMatcher | null): { text: string; names: number; emails: number } | null {
  if (type === "paragraph" && INSTRUCTORS_PARAGRAPH.test(text)) return null;
  let names = 0;
  let emails = 0;
  const lines = text.split("\n").map((line) => {
    const prose = removeNamesFromProse(type === "list" ? removeInstructorNames(line) : line, matcher);
    names += prose.names;
    emails += prose.emails;
    return prose.text;
  });
  const out = lines.join("\n");
  return { text: out === text ? text : out, names, emails };
}

/** A link to an instructor's page or to an email address (pure). */
export function isPersonLink(targetUrl: string, text: string): boolean {
  return INSTRUCTOR_PAGE.test(targetUrl) || /^mailto:/i.test(targetUrl) || new RegExp(EMAIL, "u").test(text);
}

/** An instructor page's address, its id included, wherever it appears in a page's HTML. */
const INSTRUCTOR_PAGE_IN_HTML = /(\/instructor\/)[^"'\s<>?#]+/gi;

/**
 * A crawled page's HTML without people (pure), for the database dump: the
 * listed instructors' names (in any form the matcher knows) become "the
 * instructor(s)", emails and mailto links go, and instructor page ids become
 * "removed". The markup is otherwise left as it was; it is no longer the
 * page as crawled, so it is for the dump only.
 */
export function redactRawHtml(html: string, matcher: NameMatcher | null): { html: string; names: number; emails: number } {
  let names = 0;
  let emails = 0;
  let out = html.replace(/&nbsp;|&#160;/gi, " ");
  out = out.replace(/mailto:[^"'\s<>]+/gi, () => (emails++, "mailto:removed"));
  out = out.replace(new RegExp(EMAIL, "gu"), () => (emails++, "removed"));
  out = out.replace(INSTRUCTOR_PAGE_IN_HTML, "$1removed");
  if (matcher) out = out.replace(matcher.mention, () => (names++, "the instructor"));
  return { html: out === html ? html : out, names, emails };
}

/**
 * Listed names, instructor page ids and (with `emails`) email addresses still
 * in a text (pure): the dump's final check. Emails are checked on Stanford's
 * own rows only; other sites' public contact addresses are theirs to publish.
 */
export function peopleLeftIn(text: string, matcher: NameMatcher | null, emails = true): string[] {
  const found = emails ? [...text.matchAll(new RegExp(EMAIL, "gu"))].map((m) => m[0]).filter((e) => !/\.(png|jpe?g|gif|svg|webp|css|js)$/i.test(e)) : [];
  if (matcher) found.push(...[...text.matchAll(matcher.mention)].map((m) => m[0]));
  for (const m of text.matchAll(INSTRUCTOR_PAGE_IN_HTML)) if (!/\/instructor\/removed$/i.test(m[0])) found.push(m[0]);
  return found;
}

/**
 * A document without its people (pure; unit-tested): the "Instructors:"
 * paragraphs dropped, the names cut out of each schedule line, names and
 * emails taken out of the prose, the links to instructor pages and email
 * addresses dropped. Everything else is returned as is, contentHash included
 * (it stays the stored document's hash). `names`: the instructors the site
 * lists (instructorNamesIn over all its documents); by default, the document's own.
 */
export function redactInstructorNames(doc: ExportDocument, names: KnownName[] | NameMatcher | null = instructorNamesIn([doc])): InstructorRedaction {
  const matcher = Array.isArray(names) ? nameMatcher(names) : names;
  let blocksDropped = 0;
  let blocksChanged = 0;
  let namesReplaced = 0;
  let emailsRemoved = 0;
  const blocks: ExportBlock[] = [];
  for (const block of doc.blocks) {
    const result = redactBlockText(block.type, block.text, matcher);
    if (result === null) {
      blocksDropped++;
      continue;
    }
    namesReplaced += result.names;
    emailsRemoved += result.emails;
    if (result.text !== block.text) {
      blocksChanged++;
      blocks.push({ ...block, text: result.text });
    } else blocks.push(block);
  }
  const links = doc.links.filter((link) => !isPersonLink(link.targetUrl, link.text));
  return { document: { ...doc, blocks, links }, blocksDropped, blocksChanged, linksDropped: doc.links.length - links.length, namesReplaced, emailsRemoved };
}
