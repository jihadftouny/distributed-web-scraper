import { describe, expect, it } from "vitest";

import { decodeDocumentId } from "../api/documentId.js";
import {
  AUB_COPY_NOTE,
  defaultVersionsNote,
  describeChange,
  pickMultiVersionDocument,
  renderReadme,
  TEST_SITE_NOTE,
  toExportDocument,
  type ExportBlock,
  type ExportDocument,
  type SiteExport,
  type VersionedDocument,
  type VersionRow,
} from "./export.js";

const row: VersionRow = {
  id: "42",
  site: "stanford",
  document_key: "CS 106A",
  version: 2,
  url: "https://explorecourses.stanford.edu/search?q=CS",
  title: "CS 106A: Programming Methodology",
  course_code: "CS 106A",
  content_hash: "ab".repeat(32),
  removed: false,
  crawled_at: new Date("2026-12-02T18:00:00.000Z"),
};

describe("toExportDocument", () => {
  it("has the brief's fields, the course code and the links, with the API's id", () => {
    const doc = toExportDocument(
      row,
      [
        { version_id: "42", type: "heading", heading_level: 2, text: "CS 106A", table_header: null, table_rows: null },
        { version_id: "42", type: "table", heading_level: null, text: "Term | Units\nAut | 5", table_header: ["Term", "Units"], table_rows: [["Aut", "5"]] },
      ],
      [{ version_id: "42", target_url: "https://explorecourses.stanford.edu/instructor/x", link_text: "An instructor" }],
    );
    expect(doc).toEqual({
      id: doc.id,
      site: "stanford",
      documentKey: "CS 106A",
      version: 2,
      url: "https://explorecourses.stanford.edu/search?q=CS",
      title: "CS 106A: Programming Methodology",
      courseCode: "CS 106A",
      contentHash: "ab".repeat(32),
      removed: false,
      crawledAt: "2026-12-02T18:00:00.000Z",
      blocks: [
        { type: "heading", level: 2, text: "CS 106A", header: null, rows: null },
        { type: "table", level: null, text: "Term | Units\nAut | 5", header: ["Term", "Units"], rows: [["Aut", "5"]] },
      ],
      links: [{ targetUrl: "https://explorecourses.stanford.edu/instructor/x", text: "An instructor" }],
    });
    expect(decodeDocumentId(doc.id)).toEqual({ site: "stanford", documentKey: "CS 106A" });
  });
});

describe("renderReadme", () => {
  const site = (name: string, documents: number): SiteExport => ({
    site: name, file: `${name}.jsonl`, documents, removed: 0, withSeveralVersions: 0, blocks: documents * 10, tables: 1, links: documents * 5, bytes: 2_500_000,
  });
  const version = (n: number, paragraph: string): ExportDocument => ({
    ...toExportDocument({ ...row, site: "testsite", document_key: "http://testserver:4100/", version: n, title: "Test site home | home", course_code: null }, [
      { version_id: "1", type: "paragraph", heading_level: null, text: paragraph, table_header: null, table_rows: null },
    ], []),
  });

  it("gives the date, the command, the counts per site and the total", () => {
    const text = renderReadme({ date: "2026-12-02", command: "npm run export", sites: [site("aub", 150), site("yale", 560)], versions: null });
    expect(text).toContain("Made on 2026-12-02 with `npm run export`");
    expect(text).toContain("710 cleaned documents in all");
    expect(text).toContain("| aub | `aub.jsonl` | 150 | 1500 | 1 | 750 | 2.5 MB |");
    expect(text).toContain("| yale | `yale.jsonl` | 560 |");
    expect(text).not.toContain("several versions");
  });

  it("says when sites are cut to a limit, and which documents were left out as removed", () => {
    const text = renderReadme({ date: "2026-12-02", command: "npm run export -- --limit 120", sites: [{ ...site("aub", 120), removed: 2 }], limit: 120, versions: null });
    expect(text).toContain("cut to its first 120 documents");
    expect(text).toContain("Left out: documents whose latest version marks them removed (aub: 2)");
  });

  it("says the Stanford file has no instructors' names, why, and that contentHash is the stored document's", () => {
    const redacted = { namesKnown: 2, documents: 2, blocksDropped: 2, blocksChanged: 2, linksDropped: 3, namesReplaced: 1, emailsRemoved: 1 };
    const text = renderReadme({ date: "2026-12-04", command: "npm run export", sites: [site("aub", 150), { ...site("stanford", 107), redacted }], versions: null });
    expect(text).toContain("Instructors' names are removed from `stanford.jsonl` at export");
    expect(text).toContain("because Stanford's terms restrict republishing");
    expect(text).toContain("`contentHash` is still the hash of the stored document, so it won't match the redacted text.");
    expect(renderReadme({ date: "2026-12-04", command: "npm run export", sites: [site("aub", 150)], versions: null })).not.toContain("Instructors' names");
  });

  it("names the multi-version document, how it got its versions, and what changed in each version (pipes escaped)", () => {
    const versions = [version(1, "The first text."), version(2, "Second | edited."), version(3, "Third.")];
    const text = renderReadme({
      date: "2026-12-02",
      command: "npm run export",
      sites: [site("aub", 1)],
      versions: { site: "testsite", documentKey: "http://testserver:4100/", id: "x", file: "several-versions.json", versions },
      versionsNote: TEST_SITE_NOTE,
    });
    expect(text).toContain("`http://testserver:4100/` on site `testsite`, with all 3 versions");
    expect(text).toContain("local test site");
    expect(text).toContain("| Version | Crawled at | Hash | Blocks | What changed (from the version before) |");
    expect(text).toContain("| 1 | 2026-12-02T18:00:00.000Z | `abababababab` | 1 | first version: 1 blocks (0 tables), 0 links |");
    expect(text).toContain('| 2 | 2026-12-02T18:00:00.000Z | `abababababab` | 1 | paragraph changed: "The first text." → "Second \\| edited." |');
  });
});

describe("describeChange: what changed from one version to the next (the README's column)", () => {
  const paragraph = (text: string): ExportBlock => ({ type: "paragraph", level: null, text, header: null, rows: null });
  const table = (rows: string[][]): ExportBlock => ({ type: "table", level: null, text: rows.map((r) => r.join(" | ")).join("\n"), header: ["For Regular Admission to:", "Deadline"], rows });
  const at = (n: number, blocks: ExportBlock[], extra: Partial<ExportDocument> = {}): ExportDocument => ({
    ...toExportDocument({ ...row, version: n, course_code: null }, [], []),
    blocks,
    links: [{ targetUrl: "https://www.aub.edu/", text: "AUB" }],
    ...extra,
  });
  const deadlines = [["Spring term of academic year 2026-27", "October 31, 2026"], ["Fall term of academic year 2027-28", "December 20, 2026"]];
  const v1 = at(1, [paragraph("A copy."), table(deadlines), paragraph("For more information about deadlines, visit the site.")]);
  const v2 = at(2, [paragraph("A copy."), table([deadlines[0]!, ["Fall term of academic year 2027-28", "January 10, 2027"]]), paragraph("For more information about deadlines, visit the site.")]);
  const v3 = at(3, [v2.blocks[0]!, v2.blocks[1]!, paragraph("Late applications are considered only if places remain."), v2.blocks[2]!]);

  it("the first version: its size", () => {
    expect(describeChange(undefined, v1)).toBe("first version: 3 blocks (1 table), 1 links");
  });

  it("a changed table names only the row that changed", () => {
    expect(describeChange(v1, v2)).toBe('table changed: row "Fall term of academic year 2027-28 | December 20, 2026" now "Fall term of academic year 2027-28 | January 10, 2027"');
  });

  it("an added block is named with its text", () => {
    expect(describeChange(v2, v3)).toBe('paragraph added: "Late applications are considered only if places remain."');
  });

  it("a long paragraph's change is cut down to the part that differs", () => {
    const before = `${"Words before the change. ".repeat(10)}The fee is $50.${" Words after the change.".repeat(10)}`;
    const after = before.replace("$50", "$75");
    const text = describeChange(at(1, [paragraph(before)]), at(2, [paragraph(after)]));
    expect(text).toMatch(/^paragraph changed: "….*The fee is \$50\..*…" → "….*The fee is \$75\..*…"$/);
    expect(text.length).toBeLessThan(250);
  });

  it("a title change, a dropped block, a removal, and a return after one", () => {
    expect(describeChange(v1, at(2, v1.blocks.slice(0, 2), { title: "New title" }))).toBe(
      `title "${v1.title}" → "New title"; paragraph dropped: "For more information about deadlines, visit the site."`,
    );
    const removed = at(2, [], { removed: true, contentHash: null });
    expect(describeChange(v1, removed)).toBe("marked removed: the site answered 404 or 410");
    expect(describeChange(removed, at(3, v1.blocks))).toBe("back after a removal: 3 blocks (1 table), 1 links");
  });
});

describe("pickMultiVersionDocument: the document several-versions.json shows", () => {
  const candidate = (documentKey: string, fields: Partial<VersionedDocument>): VersionedDocument => ({
    site: "testsite", documentKey, versions: 2, contentVersions: 2, latestRemoved: false, lastCrawledAt: new Date("2026-12-02T10:00:00Z"), ...fields,
  });

  it("content changes beat a removal, even a newer one", () => {
    const removal = candidate("gone", { contentVersions: 1, latestRemoved: true, lastCrawledAt: new Date("2026-12-03T10:00:00Z") });
    const edited = candidate("edited", {});
    expect(pickMultiVersionDocument([removal, edited])?.documentKey).toBe("edited");
  });

  it("the most content versions first: three versions with content beat two, and two beat one plus a removal", () => {
    const three = candidate("aub-copy", { versions: 3, contentVersions: 3, lastCrawledAt: new Date("2026-12-01T10:00:00Z") });
    expect(pickMultiVersionDocument([candidate("edited", {}), three, candidate("gone", { contentVersions: 1, latestRemoved: true })])?.documentKey).toBe("aub-copy");
  });

  it("on equal content versions: one that wasn't removed, then the most versions, then the most recent", () => {
    const removedLater = candidate("removed-later", { versions: 3, contentVersions: 2, latestRemoved: true });
    expect(pickMultiVersionDocument([removedLater, candidate("still-there", {})])?.documentKey).toBe("still-there");
    const older = candidate("older", { lastCrawledAt: new Date("2026-12-01T10:00:00Z") });
    expect(pickMultiVersionDocument([older, candidate("newer", { lastCrawledAt: new Date("2026-12-03T10:00:00Z") })])?.documentKey).toBe("newer");
  });

  it("none with more than one version: null", () => {
    expect(pickMultiVersionDocument([])).toBeNull();
    expect(pickMultiVersionDocument([candidate("one", { versions: 1, contentVersions: 1 })])).toBeNull();
  });
});

describe("defaultVersionsNote: how the document got its versions", () => {
  it("the AUB copy says what it is (a copy, not aub.edu) and how its versions were made", () => {
    expect(defaultVersionsNote({ site: "testsite", documentKey: "http://testserver:4100/copies/aub-admissions/mx1abc" })).toBe(AUB_COPY_NOTE);
    expect(AUB_COPY_NOTE).toContain("a copy of a real AUB page");
    expect(AUB_COPY_NOTE).toContain("not by aub.edu");
    expect(AUB_COPY_NOTE).toContain("npm run prove:aub-copy");
  });

  it("another test-site page gets the general test-site note; a real site gets none", () => {
    expect(defaultVersionsNote({ site: "testsite", documentKey: "http://testserver:4100/scenario/doc/x-changed" })).toBe(TEST_SITE_NOTE);
    expect(defaultVersionsNote({ site: "aub", documentKey: "https://www.aub.edu/x" })).toBeUndefined();
    expect(defaultVersionsNote(null)).toBeUndefined();
  });
});
