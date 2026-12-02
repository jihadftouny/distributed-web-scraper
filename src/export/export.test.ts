import { describe, expect, it } from "vitest";

import { decodeDocumentId } from "../api/documentId.js";
import { renderReadme, TEST_SITE_NOTE, toExportDocument, type ExportDocument, type SiteExport, type VersionRow } from "./export.js";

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

  it("names the multi-version document, how it got its versions, and each version's first paragraph (pipes escaped)", () => {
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
    expect(text).toContain("| 2 | 2026-12-02T18:00:00.000Z | `abababababab` | Test site home \\| home | Second \\| edited. |");
  });
});
