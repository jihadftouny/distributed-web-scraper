import { splitTitleLine } from "../crawler/documents.js";
import { CURRENT_VERSION_SQL } from "../rag/current.js";
import type { Pool } from "../shared/db.js";
import { createLogger } from "../shared/logger.js";
import { formerCodes } from "./facts.js";
import { courseKey, displayCode } from "./ontology.js";

const log = createLogger("resolve");

/**
 * Entity resolution for Yale's renumbering (graph/ontology.md, "Identity
 * rules"; ADR-025). Yale's titles use four digits ("CPSC 2010"), its
 * prerequisite text often the old three ("CPSC 201"). A mention's code is
 * resolved in this order:
 *
 *   1. exact: a course with that code exists → that course (the rule that
 *      wins: "if the course ID is not exactly the same, then it is
 *      definitely not the same course, unless this has been proven wrong by
 *      the data");
 *   2. "Formerly X": a course whose description says "Formerly X" is X's
 *      new number → certain;
 *   3. add a 0: "CPSC 201" → "CPSC 2010" if that course exists → loose:
 *      these go into the 20-merge hand check;
 *   4. otherwise the old code stays a node of its own.
 *
 * Every merge is recorded (kg_merges), and the old code is kept as an alias.
 */

export interface Merge {
  type: "Course" | "Instructor";
  fromKey: string;
  toKey: string;
  rule: "formerly" | "add-a-0" | "title-removed";
  certain: boolean;
  detail: string;
}

export interface CourseCatalog {
  /** Every Yale code on a current title line (cross-listed ones too), in display form. */
  codes: ReadonlySet<string>;
  /** Old code → the course that says "Formerly <old code>". */
  formerly: ReadonlyMap<string, string>;
}

/** The code a mention resolves to, and the merge that made it, if any (pure). */
export function resolveCourse(site: string, code: string, catalog: CourseCatalog): { code: string; merge?: Merge } {
  if (site !== "yale" || catalog.codes.has(code)) return { code };
  const match = /^([A-Z][A-Z&]*) (\d{3})$/.exec(code);
  if (!match) return { code };
  const former = catalog.formerly.get(code);
  if (former) return { code: former, merge: { type: "Course", fromKey: courseKey(site, code), toKey: courseKey(site, former), rule: "formerly", certain: true, detail: `${former} says "Formerly ${code}"` } };
  const withZero = `${match[1]} ${match[2]}0`;
  if (catalog.codes.has(withZero)) {
    return { code: withZero, merge: { type: "Course", fromKey: courseKey(site, code), toKey: courseKey(site, withZero), rule: "add-a-0", certain: false, detail: `no course ${code}; ${withZero} exists` } };
  }
  return { code };
}

/** Builds the catalog from the old codes' map (pure): an old code claimed by two courses is left out. */
export function buildCatalog(titleLines: string[], formerlyRows: { code: string; text: string }[]): CourseCatalog {
  const codes = new Set<string>();
  for (const line of titleLines) for (const c of splitTitleLine(line).codes) {
    const d = displayCode(c);
    if (d) codes.add(d);
  }
  const claims = new Map<string, Set<string>>();
  for (const row of formerlyRows) {
    const own = displayCode(row.code);
    if (!own) continue;
    for (const old of formerCodes(row.text)) claims.set(old, (claims.get(old) ?? new Set()).add(own));
  }
  const formerly = new Map<string, string>();
  for (const [old, owners] of claims) {
    if (owners.size === 1) formerly.set(old, [...owners][0]!);
    else log.warn("an old code claimed by several courses: not merged", { old, courses: [...owners].join(",") });
  }
  return { codes, formerly };
}

let cached: { at: number; catalog: CourseCatalog } | null = null;

/** The Yale catalog from the stored pages (no model call), kept 10 minutes per process. */
export async function loadCatalog(pool: Pool): Promise<CourseCatalog> {
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.catalog;
  const startedAt = Date.now();
  const [lines, formerly] = await Promise.all([
    pool.query<{ text: string }>(
      `SELECT b.text FROM versions v JOIN blocks b ON b.version_id = v.id AND b.position = 0
        WHERE v.site = 'yale' AND v.course_code IS NOT NULL AND ${CURRENT_VERSION_SQL}`,
    ),
    pool.query<{ code: string; text: string }>(
      `SELECT v.course_code AS code, string_agg(b.text, E'\\n') AS text FROM versions v JOIN blocks b ON b.version_id = v.id
        WHERE v.site = 'yale' AND v.course_code IS NOT NULL AND b.text ~ 'Formerly' AND ${CURRENT_VERSION_SQL}
        GROUP BY v.course_code`,
    ),
  ]);
  const catalog = buildCatalog(
    lines.rows.map((r) => r.text),
    formerly.rows,
  );
  cached = { at: Date.now(), catalog };
  log.info("Yale catalog read for resolution", { codes: catalog.codes.size, formerly: catalog.formerly.size, ms: Date.now() - startedAt });
  return catalog;
}

/** Tests replace the catalog (their own sites have no Yale pages). */
export function clearCatalogCache(): void {
  cached = null;
}
