/**
 * The ontology in code (graph/ontology.md, ADR-025): the 5 node types, the
 * 8 edge types with their allowed ends, and the identity rules that turn a
 * mention into a node's key. Pure: no database, no model.
 *
 * Keys (two mentions are one entity exactly when their keys are equal):
 *   Course       <site>:<code, spaces and Yale's term letters removed>   yale:CPSC3700
 *   Instructor   <site>:<name, titles removed, lower-cased>              yale:tesca fitzgerald
 *   Department   <site>:<code>                                           yale:CPSC
 *   Program      <site>:<name, lower-cased>                              aub:minor in data science
 *   Topic        <name, lower-cased>                                     machine learning
 * Yale's old three-digit numbers are joined to the new ones by the merge
 * rules in graph/resolve.ts ("Formerly X", then add a 0).
 */

export const NODE_TYPES = ["Course", "Instructor", "Department", "Program", "Topic"] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export const EDGE_TYPES = ["REQUIRES", "CROSS_LISTED_AS", "TEACHES", "BELONGS_TO", "MEMBER_OF", "COVERS", "PROGRAM_REQUIRES", "OFFERED_BY"] as const;
export type EdgeType = (typeof EDGE_TYPES)[number];

/** Each edge type's allowed ends and its property, if any (graph/ontology.md, "Edge types"). */
export const EDGE_RULES: Readonly<Record<EdgeType, { from: NodeType; to: NodeType; kinds?: readonly string[] }>> = {
  REQUIRES: { from: "Course", to: "Course", kinds: ["required", "recommended"] },
  CROSS_LISTED_AS: { from: "Course", to: "Course" },
  TEACHES: { from: "Instructor", to: "Course" },
  BELONGS_TO: { from: "Course", to: "Department" },
  MEMBER_OF: { from: "Instructor", to: "Department" },
  COVERS: { from: "Course", to: "Topic" },
  PROGRAM_REQUIRES: { from: "Program", to: "Course", kinds: ["required", "elective"] },
  OFFERED_BY: { from: "Program", to: "Department" },
};

/** Instructors only where the site publishes them and we keep them (ADR-025: Yale only). */
export const SITES_WITH_INSTRUCTORS: ReadonlySet<string> = new Set(["yale"]);

/** A course code as written in a catalog: a subject (letters, &) and a number, maybe a letter after it. */
export const COURSE_CODE = /^([A-Z][A-Z&]{0,7})\s*(\d{1,4})([A-Z]{0,3})([a-z]{0,2}(?:\s+or\s+[a-z]{1,2})?)$/;

/**
 * A code in one form (pure): "CPSC 3700a" → "CPSC 3700", "S&DS1230" →
 * "S&DS 1230", "CS 106A" → "CS 106A". Yale's term letters (lower-case a,
 * b, c) are dropped; an upper-case letter is part of the number. null when it
 * isn't a code.
 */
export function displayCode(raw: string): string | null {
  const match = COURSE_CODE.exec(raw.trim().replace(/\s+/g, " "));
  if (!match) return null;
  return `${match[1]} ${match[2]}${match[3]}`;
}

export const courseKey = (site: string, code: string): string => `${site}:${code.replace(/\s+/g, "").toUpperCase()}`;
export const departmentKey = (site: string, code: string): string => `${site}:${code.replace(/\s+/g, "").toUpperCase()}`;
export const programKey = (site: string, name: string): string => `${site}:${squashName(name)}`;
export const topicKey = (name: string): string => squashName(name);
export const instructorKey = (site: string, name: string): string => `${site}:${squashName(instructorName(name))}`;

/** Lower-case, one space between words, no surrounding punctuation. */
export function squashName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[\s.,;:]+|[\s.,;:]+$/g, "");
}

/** A person's name without titles ("Prof. Maria Rivera" → "Maria Rivera"), spaces tidied; the original stays an alias. */
export function instructorName(name: string): string {
  return name
    .replace(/\b(?:Prof(?:essor)?|Dr|Mr|Mrs|Ms|Mx)\.?\s+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The subject part of a code: "CPSC 3700" → "CPSC". */
export function subjectOf(code: string): string {
  return code.split(" ")[0]!;
}
