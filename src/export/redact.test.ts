import { describe, expect, it } from "vitest";

import type { ExportBlock, ExportDocument } from "./export.js";
import { redactInstructorNames, removeInstructorNames, SITES_WITHOUT_INSTRUCTOR_NAMES } from "./redact.js";

/** Lines as Explore Courses writes them (from the real Stanford export, Dec 2026). */
const LECTURE =
  "CHEMENG 105A | 4 units | UG Reqs: None | Class # 2018 | Section 01 | Grading: Letter (ABCD/NP) | LEC | Session: 2026-2027 Winter 1 | In Person 01/04/2027 - 03/12/2027 Mon, Wed, Fri 3:00 PM - 4:20 PM at Hewlett Teaching Center 102 with Doe, J. (PI); Roe, R. (TA) Exam Date/Time: 2027-03-16 8:30am - 11:30am (Exam Schedule) Instructors: Doe, J. (PI); Roe, R. (TA) Notes: Students must enroll in one of the four discussion sections.";
const LECTURE_REDACTED =
  "CHEMENG 105A | 4 units | UG Reqs: None | Class # 2018 | Section 01 | Grading: Letter (ABCD/NP) | LEC | Session: 2026-2027 Winter 1 | In Person 01/04/2027 - 03/12/2027 Mon, Wed, Fri 3:00 PM - 4:20 PM at Hewlett Teaching Center 102 Exam Date/Time: 2027-03-16 8:30am - 11:30am (Exam Schedule) Notes: Students must enroll in one of the four discussion sections.";
const DISCUSSION =
  "CHEMENG 105A | UG Reqs: None | Class # 30152 | Section 02 | Grading: Letter (ABCD/NP) | DIS | Session: 2026-2027 Winter 1 | In Person 01/04/2027 - 03/12/2027 Thu 1:30 PM - 2:20 PM at Departmental Room with Doe, J. (PI); Roe, R. (TA) Instructors: Doe, J. (PI); Roe, R. (TA)";
const DISCUSSION_REDACTED =
  "CHEMENG 105A | UG Reqs: None | Class # 30152 | Section 02 | Grading: Letter (ABCD/NP) | DIS | Session: 2026-2027 Winter 1 | In Person 01/04/2027 - 03/12/2027 Thu 1:30 PM - 2:20 PM at Departmental Room";
const NO_NAMES =
  "EPS 1 | UG Reqs: GER: DB-NatSci, WAY-AQR, WAY-SMA | Class # 24814 | Section 02 | Grading: Letter or Credit/No Credit | LBS | Session: 2026-2027 Winter 1 | In Person 01/04/2027 - 03/12/2027 Tue 3:00 PM - 5:50 PM at 320-227";

function block(type: ExportBlock["type"], text: string): ExportBlock {
  return { type, level: type === "heading" ? 2 : null, text, header: null, rows: null };
}

function course(blocks: ExportBlock[], links: ExportDocument["links"] = []): ExportDocument {
  return {
    id: "c3RhbmZvcmQKQ0hFTUVORyAxMDVB",
    site: "stanford",
    documentKey: "CHEMENG 105A",
    version: 1,
    url: "https://explorecourses.stanford.edu/search?q=CHEMENG",
    title: "Applied Mathematics in Chemical Engineering A",
    courseCode: "CHEMENG 105A",
    contentHash: "ab".repeat(32),
    removed: false,
    crawledAt: "2026-12-02T17:32:07.771Z",
    blocks,
    links,
  };
}

describe("removeInstructorNames (one schedule line)", () => {
  it("cuts the 'with <names>' and 'Instructors: <names>' parts, keeping days, times, room, exam and notes", () => {
    expect(removeInstructorNames(LECTURE)).toBe(LECTURE_REDACTED);
  });

  it("works when the names end the line", () => {
    expect(removeInstructorNames(DISCUSSION)).toBe(DISCUSSION_REDACTED);
  });

  it("a name with no role in brackets", () => {
    expect(removeInstructorNames("In Person Thu 1:30 PM - 2:20 PM at Y2E2 111 with Doe, J. Instructors: Doe, J. Notes: Bring a laptop.")).toBe(
      "In Person Thu 1:30 PM - 2:20 PM at Y2E2 111 Notes: Bring a laptop.",
    );
    expect(removeInstructorNames("at Y2E2 111 with Doe, J.; Roe, R. (TA) Exam Date/Time: 2027-03-16")).toBe("at Y2E2 111 Exam Date/Time: 2027-03-16");
  });

  it("several instructors, surnames of two words or with a hyphen, and other roles", () => {
    expect(
      removeInstructorNames(
        "Mon 9:00 AM at Econ 140 with Abu-Example, M. (PI); De Sample, G. (PI); Rivera Example, Y. (TA); Di Testa, S. (SI) Instructors: Abu-Example, M. (PI); De Sample, G. (PI); Rivera Example, Y. (TA); Di Testa, S. (SI)",
      ),
    ).toBe("Mon 9:00 AM at Econ 140");
  });

  it("two meetings on one line: each loses its names, the second meeting stays", () => {
    expect(
      removeInstructorNames(
        "In Person 01/04/2027 - 03/12/2027 Thu 2:30 PM - 3:20 PM at Econ 140 with Doe, J. (PI); Roe, R. (TA) 01/04/2027 - 03/12/2027 Thu 3:30 PM - 4:20 PM at Econ 140 with Doe, J. (PI); Roe, R. (TA) Instructors: Doe, J. (PI); Roe, R. (TA)",
      ),
    ).toBe("In Person 01/04/2027 - 03/12/2027 Thu 2:30 PM - 3:20 PM at Econ 140 01/04/2027 - 03/12/2027 Thu 3:30 PM - 4:20 PM at Econ 140");
  });

  it("a line with no names is returned unchanged", () => {
    expect(removeInstructorNames(NO_NAMES)).toBe(NO_NAMES);
    expect(removeInstructorNames("Notes: Lab time, day and instructor are TBD and will be added by March 1.")).toBe(
      "Notes: Lab time, day and instructor are TBD and will be added by March 1.",
    );
  });
});

describe("redactInstructorNames (one document)", () => {
  it("drops the 'Instructors:' paragraph (several instructors, ' ; ' between them) and counts it", () => {
    const doc = course([block("heading", "CHEMENG 105A: Applied Mathematics"), block("paragraph", "Terms: Win | Units: 4"), block("paragraph", "Instructors: Doe, J. (PI) ; Roe, R. (TA)")]);
    const result = redactInstructorNames(doc);
    expect(result.document.blocks).toEqual([block("heading", "CHEMENG 105A: Applied Mathematics"), block("paragraph", "Terms: Win | Units: 4")]);
    expect(result).toMatchObject({ blocksDropped: 1, blocksChanged: 0, linksDropped: 0 });
  });

  it("drops an 'Instructors:' paragraph whose one name has no role", () => {
    const result = redactInstructorNames(course([block("paragraph", "Instructors: Doe, J.")]));
    expect(result.document.blocks).toEqual([]);
    expect(result.blocksDropped).toBe(1);
  });

  it("cuts the names out of each line of a schedule list, counting the block once", () => {
    const doc = course([block("list", [LECTURE, DISCUSSION, NO_NAMES].join("\n"))]);
    const result = redactInstructorNames(doc);
    expect(result.document.blocks).toEqual([block("list", [LECTURE_REDACTED, DISCUSSION_REDACTED, NO_NAMES].join("\n"))]);
    expect(result).toMatchObject({ blocksDropped: 0, blocksChanged: 1, linksDropped: 0 });
  });

  it("drops the links to instructor pages and keeps the others", () => {
    const room = { targetUrl: "http://campus-map.stanford.edu/?srch=Departmental+Room", text: "Departmental Room" };
    const exams = { targetUrl: "https://registrar.stanford.edu/students/final-exams", text: "Exam Schedule" };
    const doc = course([block("paragraph", "Terms: Win | Units: 4")], [
      room,
      { targetUrl: "https://explorecourses.stanford.edu/instructor/jdoe", text: "Doe, J. (PI)" },
      { targetUrl: "https://explorecourses.stanford.edu/instructor/rroe", text: "Roe, R. (TA)" },
      exams,
    ]);
    const result = redactInstructorNames(doc);
    expect(result.document.links).toEqual([room, exams]);
    expect(result.linksDropped).toBe(2);
  });

  it("a document with no names comes back unchanged (descriptions that mention 'instructor' included), hash and all", () => {
    const doc = course(
      [
        block("heading", "EPS 1: Introduction to Geology"),
        block("paragraph", "Leading field trips under supervision of the instructor. Prerequisite: consent of instructor."),
        block("list", NO_NAMES),
      ],
      [{ targetUrl: "http://campus-map.stanford.edu/?srch=320-227", text: "320-227" }],
    );
    const result = redactInstructorNames(doc);
    expect(result.document).toEqual(doc);
    expect(result).toMatchObject({ blocksDropped: 0, blocksChanged: 0, linksDropped: 0 });
  });

  it("keeps the stored contentHash and every other field, and doesn't change the document it was given", () => {
    const doc = course([block("paragraph", "Instructors: Doe, J. (PI)"), block("list", DISCUSSION)]);
    const before = structuredClone(doc);
    const { document } = redactInstructorNames(doc);
    expect({ ...document, blocks: [], links: [] }).toEqual({ ...doc, blocks: [], links: [] });
    expect(doc).toEqual(before);
  });

  it("applies to Stanford only", () => {
    expect([...SITES_WITHOUT_INSTRUCTOR_NAMES]).toEqual(["stanford"]);
  });
});
