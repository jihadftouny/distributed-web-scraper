import type { ExportBlock, ExportDocument } from "./export.js";

/**
 * Instructors' names out of the exported Stanford documents (Dec 4, 2026):
 * Stanford's terms restrict republishing, and the names are the only personal
 * data in the export. Only the export changes: the database, the crawler, the
 * API and the UI keep the documents as crawled, so `contentHash` in the export
 * is still the hash of the stored document, not of the redacted text.
 *
 * Explore Courses names instructors in three places, all handled here:
 * - a paragraph: "Instructors: Doe, J. (PI) ; Roe, R. (TA)" (dropped);
 * - each schedule line of a list block: "... at Departmental Room with
 *   Doe, J. (PI); Roe, R. (TA) Exam Date/Time: ... Instructors:
 *   Doe, J. (PI); Roe, R. (TA) Notes: ..." (the "with <names>" and
 *   "Instructors: <names>" parts cut out, the rest kept as it was);
 * - a link per instructor to their page (/instructor/<id>) (dropped).
 */

/** The sites whose export leaves instructors' names out (Stanford's terms restrict republishing). */
export const SITES_WITHOUT_INSTRUCTOR_NAMES: ReadonlySet<string> = new Set(["stanford"]);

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

/** "with <names>" after a meeting's time and room. A line can hold several meetings, each with its own. */
const WITH_NAMES = new RegExp(` with ${NAMES}`, "gu");
/** "Instructors: <names>" inside a schedule line. */
const INSTRUCTORS_NAMES = new RegExp(String.raw`\s*\bInstructors:\s*${NAMES}`, "gu");
/** A paragraph that is the course's list of instructors. */
const INSTRUCTORS_PARAGRAPH = /^\s*Instructors:/;
/** A link to an instructor's page (its text is the name, its URL their id). */
const INSTRUCTOR_PAGE = /^https?:\/\/explorecourses\.stanford\.edu\/instructor\//i;

export interface InstructorRedaction {
  document: ExportDocument;
  /** "Instructors: ..." paragraphs left out. */
  blocksDropped: number;
  /** List blocks (the schedule) whose text lost names. */
  blocksChanged: number;
  /** Links to an instructor's page left out. */
  linksDropped: number;
}

/** One schedule line without its "with <names>" and "Instructors: <names>" parts; anything else stays as it was. */
export function removeInstructorNames(line: string): string {
  const cut = line.replace(WITH_NAMES, "").replace(INSTRUCTORS_NAMES, "");
  return cut === line ? line : cut.trim();
}

/**
 * A document without its instructors' names (pure; unit-tested): the
 * "Instructors:" paragraphs dropped, the names cut out of each schedule line,
 * the links to instructor pages dropped. Everything else is returned as is,
 * contentHash included (it stays the stored document's hash).
 */
export function redactInstructorNames(doc: ExportDocument): InstructorRedaction {
  let blocksDropped = 0;
  let blocksChanged = 0;
  const blocks: ExportBlock[] = [];
  for (const block of doc.blocks) {
    if (block.type === "paragraph" && INSTRUCTORS_PARAGRAPH.test(block.text)) {
      blocksDropped++;
      continue;
    }
    if (block.type === "list") {
      const text = block.text.split("\n").map(removeInstructorNames).join("\n");
      if (text !== block.text) {
        blocksChanged++;
        blocks.push({ ...block, text });
        continue;
      }
    }
    blocks.push(block);
  }
  const links = doc.links.filter((link) => !INSTRUCTOR_PAGE.test(link.targetUrl));
  return { document: { ...doc, blocks, links }, blocksDropped, blocksChanged, linksDropped: doc.links.length - links.length };
}
