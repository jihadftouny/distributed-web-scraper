import { describe, expect, it } from "vitest";

import type { ExportBlock, ExportDocument } from "./export.js";
import {
  instructorNamesIn,
  isPersonLink,
  nameMatcher,
  peopleLeftIn,
  redactBlockText,
  redactRawHtml,
  redactInstructorNames,
  removeInstructorNames,
  removeNamesFromProse,
  SITES_WITHOUT_INSTRUCTOR_NAMES,
  type KnownName,
} from "./redact.js";

/**
 * Lines shaped as Explore Courses writes them (the real Stanford export, Dec
 * 2026), with made-up people: no real name or email is kept in the tests.
 */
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

/** The instructors a site lists, as instructorNamesIn reads them. */
const LISTED: KnownName[] = [
  { surname: "Doe", given: "J." },
  { surname: "Roe", given: "R." },
  { surname: "Moe", given: "T." },
  { surname: "Poe", given: "S." },
  { surname: "Zeta", given: "P." },
];
const MATCHER = nameMatcher(LISTED);
const prose = (text: string): string => removeNamesFromProse(text, MATCHER).text;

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

describe("instructorNamesIn", () => {
  it("reads the 'Instructors:' lists, the instructor links and 'Instructor: Jane Doe' in prose, once each", () => {
    const doc = course(
      [
        block("paragraph", "Instructors: Doe, J. (PI) ; Rivera Example, Y. (TA)"),
        block("list", DISCUSSION),
        block("paragraph", "Contact the office for a code. Instructor: Sam Poe."),
      ],
      [{ targetUrl: "https://explorecourses.stanford.edu/instructor/tmoe", text: "Moe, T. (PI)" }],
    );
    expect(instructorNamesIn([doc])).toEqual([
      { surname: "Doe", given: "J." },
      { surname: "Rivera Example", given: "Y." },
      { surname: "Roe", given: "R." },
      { surname: "Poe", given: "S." },
      { surname: "Moe", given: "T." },
    ]);
  });
});

describe("removeNamesFromProse (descriptions and notes)", () => {
  it("a listed name written out, with a matching first name or initial, or a title, becomes 'the instructor'", () => {
    expect(prose("This course is taught by Jane Doe.")).toBe("This course is taught by the instructor.");
    expect(prose("This course is taught by Professor Doe.")).toBe("This course is taught by the instructor.");
    expect(prose("Taught by Prof. Doe and Dr. Roe this year.")).toBe("Taught by the instructors this year.");
    expect(prose("Dr. Jane Q. Doe leads the labs.")).toBe("The instructor leads the labs.");
    expect(prose("Office hours with J. Doe on Fridays.")).toBe("Office hours with the instructor on Fridays.");
  });

  it("never matches a bare word, a first name that doesn't fit the initial, or a name the site doesn't list", () => {
    for (const text of [
      "Doe season starts in spring; see the Roe v. Wade case.",
      "Read Edgar Allan Poe and Mark Doe.",
      "Guest speaker Alex Smith joins in week 3.",
      "Grading distribution will be announced by Prof.",
    ]) {
      expect(prose(text)).toBe(text);
    }
  });

  it("several names in a row, with a bio in brackets, read as one 'the instructors'", () => {
    expect(prose("The course will be team taught by Jane Doe, Ray Roe (founder and formerly, VC at Example) and Tom Moe (former COO of Example).")).toBe(
      "The course will be team taught by the instructors.",
    );
  });

  it("'The instructors, A and B, are' keeps reading: 'The instructors are'", () => {
    expect(prose("The instructors, Jane Doe and Ray Roe, are both Lecturers in Management.")).toBe("The instructors are both Lecturers in Management.");
  });

  it("drops a citation that names a listed instructor, and keeps other brackets", () => {
    expect(prose("The course textbook, Breaking Patterns (Example, Jr. & Zeta). We focus on ideas.")).toBe("The course textbook, Breaking Patterns. We focus on ideas.");
    expect(prose("Meets at FISHER CLS (Hopkins) with a lab (in person).")).toBe("Meets at FISHER CLS (Hopkins) with a lab (in person).");
  });

  it("emails: the address goes, and the name attached to it", () => {
    expect(prose("If you have questions, please email Jane Doe at jdoe@example.edu. There is a fee.")).toBe(
      "If you have questions, please email the instructor. There is a fee.",
    );
    expect(prose("Contact Alex Smith (asmith@example.edu) for permission code.")).toBe("Contact the course staff for permission code.");
    expect(prose("Contact Alex Smith, asmith@example.edu, for a code.")).toBe("Contact the course staff for a code.");
    expect(prose("Questions go to the teaching team at team@example.edu.")).toBe("Questions go to the teaching team.");
    expect(prose("Write to help-desk@example.stanford.edu with questions.")).toBe("Write to the course staff with questions.");
    expect(prose("Enrollment codes will be provided via email.")).toBe("Enrollment codes will be provided via email.");
  });

  it("'Instructor: Jane Doe.' in a description is dropped, even when the site doesn't list them", () => {
    expect(removeNamesFromProse("Contact the office for a code. Instructor: Alex Smith.", null).text).toBe("Contact the office for a code.");
    expect(removeNamesFromProse("Instructors: Alex Smith and Sam Lee. Meets weekly.", null).text).toBe("Meets weekly.");
  });

  it("counts the names and emails it took out", () => {
    expect(removeNamesFromProse("Email Jane Doe at jdoe@example.edu. Taught by Ray Roe and Tom Moe.", MATCHER)).toEqual({
      text: "Email the instructor. Taught by the instructors.",
      names: 3,
      emails: 1,
    });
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

  it("finds its own instructors in its description by default, and the site's when given them", () => {
    const doc = course([block("paragraph", "Taught by Jane Doe with guest Tom Moe."), block("paragraph", "Instructors: Doe, J. (PI)")]);
    expect(redactInstructorNames(doc).document.blocks).toEqual([block("paragraph", "Taught by the instructor with guest Tom Moe.")]);
    expect(redactInstructorNames(doc, LISTED).document.blocks).toEqual([block("paragraph", "Taught by the instructor with guest the instructor.")]);
  });

  it("drops the links to instructor pages and to email addresses, and keeps the others", () => {
    const room = { targetUrl: "http://campus-map.stanford.edu/?srch=Departmental+Room", text: "Departmental Room" };
    const exams = { targetUrl: "https://registrar.stanford.edu/students/final-exams", text: "Exam Schedule" };
    const doc = course([block("paragraph", "Terms: Win | Units: 4")], [
      room,
      { targetUrl: "https://explorecourses.stanford.edu/instructor/jdoe", text: "Doe, J. (PI)" },
      { targetUrl: "https://explorecourses.stanford.edu/instructor/rroe", text: "Roe, R. (TA)" },
      { targetUrl: "mailto:jdoe@example.edu", text: "jdoe@example.edu" },
      exams,
    ]);
    const result = redactInstructorNames(doc);
    expect(result.document.links).toEqual([room, exams]);
    expect(result.linksDropped).toBe(3);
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
    const result = redactInstructorNames(doc, LISTED);
    expect(result.document).toEqual(doc);
    expect(result).toMatchObject({ blocksDropped: 0, blocksChanged: 0, linksDropped: 0, namesReplaced: 0, emailsRemoved: 0 });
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

describe("the database dump's helpers (Dec 11)", () => {
  it("redactBlockText drops an 'Instructors:' paragraph and cleans a schedule list, as the document redaction does", () => {
    expect(redactBlockText("paragraph", "Instructors: Doe, J. (PI) ; Roe, R. (TA)", MATCHER)).toBeNull();
    expect(redactBlockText("list", `${LECTURE}\n${NO_NAMES}`, MATCHER)?.text).toBe(`${LECTURE_REDACTED}\n${NO_NAMES}`);
    const same = redactBlockText("paragraph", "No people here.", MATCHER);
    expect(same).toEqual({ text: "No people here.", names: 0, emails: 0 });
  });

  it("isPersonLink: instructor pages and email addresses, nothing else", () => {
    expect(isPersonLink("https://explorecourses.stanford.edu/instructor/jdoe", "Doe, J.")).toBe(true);
    expect(isPersonLink("mailto:someone@example.edu", "Email")).toBe(true);
    expect(isPersonLink("https://example.edu/x", "write to someone@example.edu")).toBe(true);
    expect(isPersonLink("https://explorecourses.stanford.edu/search?q=CS", "CS")).toBe(false);
  });

  it("redactRawHtml takes names, emails, mailto links and instructor ids out of a page's markup, and leaves the rest", () => {
    const html =
      '<div>Instructors:&nbsp;<a href="/instructor/jdoe">Doe, J. (PI)</a>; <a href="/instructor/rroe">Roe, R.</a></div><p>Ask Jane Doe at <a href="mailto:jdoe@example.edu">jdoe@example.edu</a>.</p><p>CS 106A</p>';
    const out = redactRawHtml(html, MATCHER);
    expect(out.html).not.toMatch(/Doe|Roe|jdoe|rroe|@/);
    expect(out.html).toContain('href="/instructor/removed"');
    expect(out.html).toContain("<p>CS 106A</p>");
    expect(out.names).toBeGreaterThanOrEqual(3);
    expect(out.emails).toBe(2);
    expect(peopleLeftIn(out.html, MATCHER)).toEqual([]);
  });

  it("peopleLeftIn finds a listed name, an instructor id and (only when asked) an email", () => {
    expect(peopleLeftIn("taught by Jane Doe", MATCHER)).toEqual(["Jane Doe"]);
    expect(peopleLeftIn('<a href="/instructor/jdoe">x</a>', null, false)).toEqual(["/instructor/jdoe"]);
    expect(peopleLeftIn("contact x@example.edu", null, true)).toEqual(["x@example.edu"]);
    expect(peopleLeftIn("contact x@example.edu", null, false)).toEqual([]);
    expect(peopleLeftIn("logo@2x.png", null, true)).toEqual([]);
  });
});
