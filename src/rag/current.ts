/**
 * Which versions are indexed and searched: one rule, used by the indexer and
 * by retrieval, so the two can't disagree.
 *
 * A version counts when
 *   1. it isn't a removal marker;
 *   2. it is its document's latest version (the brief: a page's old chunks
 *      stop being retrieved as soon as it has a new version);
 *   3. it isn't a page whose courses are documents of their own (ADR-021:
 *      Yale's subject pages are answered from their course documents; the
 *      page document stays in the database as Phase 1 stored it).
 *
 * A SQL condition on a versions row named `v`.
 */
export const CURRENT_VERSION_SQL = `
      NOT v.removed
  AND NOT EXISTS (SELECT 1 FROM versions newer
                   WHERE newer.site = v.site AND newer.document_key = v.document_key AND newer.version > v.version)
  AND NOT (v.course_code IS NULL AND EXISTS (SELECT 1 FROM versions course
                   WHERE course.site = v.site AND course.url = v.url AND course.course_code IS NOT NULL))`;

/** The sites Phase 2 answers from (the local test site is left out). */
export const INDEXED_SITES = ["aub", "stanford", "yale"] as const;
