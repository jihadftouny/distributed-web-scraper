# Ontology (Phase 2, Track 1)

Decided Mon Dec 7, 2026 (ADR-025). The extraction prompt gives the LLM these types and no others: any node or edge of another type, or with ends of the wrong type, is rejected and logged. Every node and edge records its provenance: chunk, document version, source URL and the supporting text.

## Node types

| Type | Properties | Sites | Same entity when | Filled by |
|---|---|---|---|---|
| **Course** | university, code, title, credits (when listed) | Yale, Stanford, AUB | same university + same code (spaces and Yale's term letter `a`/`b` removed); Yale's old numbers below | Yale: the course's title line; Stanford: the Phase 1 course code and title; AUB: codes in requirement lists (LLM) |
| **Instructor** | university, name | **Yale only** | same university + same name without titles (Prof., Dr.) | Yale's title line |
| **Department** | university, code, name | all three | same university + same code | the subject page or the course code's prefix |
| **Program** | university, name, kind (major, minor, other) | AUB, Yale | same university + same name | LLM, from program pages |
| **Topic** | name | all three | same name, lower-cased | LLM, from course descriptions |

## Edge types

| Type | From → To | Properties | Example |
|---|---|---|---|
| REQUIRES | Course → Course | kind: required or recommended | "Prerequisite: CPSC 201" |
| CROSS_LISTED_AS | Course → Course | | "CPSC 1230a / PLSC 3508a" |
| TEACHES | Instructor → Course | term: fall, spring or none | "CPSC 1700b … Brian Scassellati" |
| BELONGS_TO | Course → Department | | CPSC 1700 → Computer Science |
| MEMBER_OF | Instructor → Department | | from the subject page the course is listed on |
| COVERS | Course → Topic | | "an introduction to machine learning" |
| PROGRAM_REQUIRES | Program → Course | kind: required or elective | "A minor in data science requires … CMPS 244" |
| OFFERED_BY | Program → Department | | the minor → Computer Science |

## Bonus types (not asked of the model)

Added Dec 9, 2026 for bonus 2 (Track 1: Phase 1's links table as extra edges; `src/graph/links.ts`). The extraction prompt never names them; they are built from the stored links with no model call (`npm run graph -- link-edges`), and the graph retrieval walks them only with `LINK_EDGES=on` (off by default).

| Type | What | Properties | Same entity when | Filled by |
|---|---|---|---|---|
| **Page** (node) | one catalog page | url (and its title as the name) | same site + same URL, lower-cased, no trailing slash | the latest version of each page |
| **LINKS_TO** (edge, Page → Page) | the page links to another page of the same site | | one edge per pair of pages | Phase 1's `links` rows; the evidence is the source page's chunk holding the link text, the link text as the span |

## Identity rules in detail

- **Exact code first.** Two mentions with the same university and the same code are one course; different codes are different courses.
- **Yale's renumbering** (titles use four digits, "CPSC 2010"; prerequisite text uses the old three, "CPSC 201"):
  1. A course whose description says "Formerly X" links the old code X to it (49 courses). Certain.
  2. Otherwise, an old code with a `0` added links to that course **if it exists** ("CPSC 201" → "CPSC 2010"). Looser: these merges go into the 20-merge hand check.
- **Cross-listed courses** are one Course node per code, joined by CROSS_LISTED_AS; the same course read from several subject pages merges by the rule above.
- **Instructors:** names are compared with titles and extra spaces removed; the original forms are kept as aliases.

## Privacy

Stanford's instructors' names and emails are removed from Stanford's text before chunking, with the same code the export uses (`src/export/redact.ts`), so they reach no chunk, no node and no database dump (his Dec 4 call; Stanford's terms restrict republishing).
