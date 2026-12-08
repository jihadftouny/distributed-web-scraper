import { splitTitleLine } from "../crawler/documents.js";
import {
  courseKey,
  departmentKey,
  displayCode,
  type EdgeType,
  instructorKey,
  instructorName,
  type NodeType,
  SITES_WITH_INSTRUCTORS,
  subjectOf,
} from "./ontology.js";

/**
 * What one chunk says, as nodes and edges (pure). Two sources, as the brief
 * asks ("reuse fields Phase 1 already extracted with selectors instead of
 * asking the LLM"):
 *
 *   - selectorFacts(): from the fields Phase 1 stored, no model call. A
 *     course document's code and title; on Yale, its title line gives the
 *     cross-listed codes and the instructors (TEACHES, with the term from
 *     the letter after the code: a = fall, b = spring) and the subject page
 *     gives the department (BELONGS_TO, MEMBER_OF).
 *   - the LLM (graph/extract.ts): what only prose holds: prerequisites
 *     (REQUIRES), topics (COVERS), programs and their requirements.
 *
 * Every fact carries the supporting text (span) it was read from.
 */

export interface NodeRef {
  type: NodeType;
  key: string;
  name: string;
  props?: Record<string, unknown>;
  /** The name exactly as the text gave it (kept as an alias). */
  alias?: string;
}

export type Method = "selector" | "llm";

export type Fact =
  | { kind: "node"; node: NodeRef; span: string; method: Method }
  | { kind: "edge"; type: EdgeType; from: NodeRef; to: NodeRef; props: Record<string, string>; span: string; method: Method };

/** One chunk with the stored fields of its document version. */
export interface ChunkContext {
  chunkId: string;
  site: string;
  documentKey: string;
  version: number;
  versionId: string;
  url: string;
  /** The version's title (a course: its title without the code). */
  title: string;
  /** Set on course documents (Stanford, Yale). */
  courseCode: string | null;
  /** Yale course documents: the first block, "CPSC 3700a, Introduction to Artificial Intelligence Tesca Fitzgerald". */
  titleLine: string | null;
  /** Yale course documents: the subject page's title, "Computer Science (CPSC)". */
  subjectTitle: string | null;
  text: string;
}

export function courseRef(site: string, code: string, title?: string): NodeRef {
  return { type: "Course", key: courseKey(site, code), name: code, alias: code, ...(title ? { props: { title } } : {}) };
}

export function departmentRef(site: string, code: string, name?: string): NodeRef {
  return { type: "Department", key: departmentKey(site, code), name: name ?? code, alias: name ?? code, props: { code } };
}

/** The term a Yale code's letter names: "CPSC 3700a" → fall, "b" → spring, "a or b" and none → none. */
export function termOf(rawCode: string): "fall" | "spring" | "none" {
  const letters = /\d[A-Z]?([a-z]{1,2}(?:\s+or\s+[a-z]{1,2})?)?\s*$/.exec(rawCode.trim())?.[1] ?? "";
  if (letters === "a") return "fall";
  if (letters === "b") return "spring";
  return "none";
}

/**
 * The instructors at the end of a Yale title line (pure): what follows the
 * course's title, split on commas and "and"; "Staff" is not a person.
 */
export function instructorsOf(titleLine: string, title: string): string[] {
  const { title: rest } = splitTitleLine(titleLine);
  if (!rest.startsWith(title)) return [];
  return rest
    .slice(title.length)
    .split(/,\s*(?:and\s+)?|\s+and\s+/)
    .map((n) => n.trim())
    .filter((n) => n !== "" && !/^staff$/i.test(n) && /^[\p{L}.' -]+$/u.test(n) && n.split(/\s+/).length <= 5);
}

/** "Computer Science (CPSC)" → "Computer Science". */
function departmentName(subjectTitle: string | null): string | undefined {
  return subjectTitle?.replace(/\s*\([^)]*\)\s*$/, "").trim() || undefined;
}

/** The facts Phase 1's fields already hold, no model call (pure). Empty for a chunk that isn't a course's. */
export function selectorFacts(ctx: ChunkContext): Fact[] {
  const code = ctx.courseCode ? displayCode(ctx.courseCode) : null;
  if (!code) return [];
  const facts: Fact[] = [];
  const course = courseRef(ctx.site, code, ctx.title);
  const span = ctx.titleLine ?? `${ctx.courseCode} ${ctx.title}`;
  facts.push({ kind: "node", node: course, span, method: "selector" });
  const ownDepartment = departmentRef(ctx.site, subjectOf(code), ctx.site === "yale" ? departmentName(ctx.subjectTitle) : undefined);
  facts.push({ kind: "edge", type: "BELONGS_TO", from: course, to: ownDepartment, props: {}, span, method: "selector" });

  if (ctx.titleLine) {
    const raw = /^[*[]?\s*(.+?)\s*,/.exec(ctx.titleLine)?.[1] ?? "";
    const rawCodes = raw.split(/\s*\/\s*|\s+and\s+/);
    const { codes } = splitTitleLine(ctx.titleLine);
    for (const other of codes.slice(1)) {
      const otherCode = displayCode(other);
      if (!otherCode || otherCode === code) continue;
      const otherCourse = courseRef(ctx.site, otherCode, ctx.title);
      facts.push({ kind: "edge", type: "CROSS_LISTED_AS", from: course, to: otherCourse, props: {}, span, method: "selector" });
      facts.push({ kind: "edge", type: "BELONGS_TO", from: otherCourse, to: departmentRef(ctx.site, subjectOf(otherCode)), props: {}, span, method: "selector" });
    }
    if (SITES_WITH_INSTRUCTORS.has(ctx.site)) {
      const term = termOf(rawCodes[0] ?? "");
      for (const person of instructorsOf(ctx.titleLine, ctx.title)) {
        const name = instructorName(person);
        const instructor: NodeRef = { type: "Instructor", key: instructorKey(ctx.site, person), name, alias: person };
        facts.push({ kind: "edge", type: "TEACHES", from: instructor, to: course, props: { term }, span, method: "selector" });
        facts.push({ kind: "edge", type: "MEMBER_OF", from: instructor, to: ownDepartment, props: {}, span, method: "selector" });
      }
    }
  }
  return facts;
}

/** Yale's "Formerly CPSC 201" (and "Formerly CPSC 200 or 201"): the old codes this course had (pure). */
export function formerCodes(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/\bFormerly\s+([A-Z][A-Z&]*)\s+(\d{3}[A-Z]?)((?:\s*(?:,|or|and|\/)\s*(?:[A-Z][A-Z&]*\s+)?\d{3}[A-Z]?)*)/g)) {
    let subject = match[1]!;
    out.push(`${subject} ${match[2]}`);
    for (const more of match[3]!.matchAll(/(?:([A-Z][A-Z&]*)\s+)?(\d{3}[A-Z]?)/g)) {
      subject = more[1] ?? subject;
      out.push(`${subject} ${more[2]}`);
    }
  }
  return [...new Set(out)];
}
