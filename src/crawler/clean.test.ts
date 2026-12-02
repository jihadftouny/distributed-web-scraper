import { readFileSync } from "node:fs";

import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";

import { cleanHtml, cleanText, isDataTable, type Block } from "./clean.js";
import { aub } from "./sites/aub.js";
import { yale } from "./sites/yale.js";

const fixture = (name: string): string => readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url), "utf8");
const allText = (blocks: Block[]): string => blocks.map((block) => block.text).join("\n");
/** A site with no content selector: the root falls back to <main>, [role=main], then <body>. */
const plain = { selectors: { title: "title" } };

describe("cleanHtml on saved real pages", () => {
  it("AUB: keeps the catalogue's headings and lists, in page order; drops menus, breadcrumbs, footer and scripts", () => {
    const blocks = cleanHtml(fixture("aub-catalogue-ug.html"), aub);
    expect(blocks[0]).toEqual({ type: "heading", level: 2, text: "Undergraduate Catalogue 2026-27" });
    // SharePoint scatters zero-width spaces through headings ("General Information" behind five of them): removed.
    expect(blocks[1]).toEqual({ type: "heading", level: 4, text: "General Information" });
    expect(blocks[2]).toEqual({
      type: "list",
      text: "Section 1 - Notice\nSection 2 - University Calendar\nSection 3 - Board of Trustees\nSection 4 - Administration\nSection 5 - The University",
    });
    expect(blocks.filter((block) => block.type === "heading")).toHaveLength(8);
    expect(allText(blocks)).toContain("Section 18 - Faculty of Arts and Sciences (FAS)");

    const text = allText(blocks);
    for (const furniture of [
      "About AUB", // the site's mega menu (in <header>)
      "Contact Us", // the footer boxes
      "Privacy Statement",
      "Registrar", // the breadcrumb
      "American University of Beirut", // the hidden <h1>
      "Page Content", // a hidden SharePoint label
      "gtag", // scripts
      "Certificate and Class Chart\nMedical", // the side menu repeats the sections as a second list
    ]) {
      expect(text, furniture).not.toContain(furniture);
    }
  });

  it("Yale: the page's own heading and paragraphs; the edition banner and print dialog are outside the content", () => {
    const blocks = cleanHtml(fixture("yale-ycps.html"), yale);
    expect(blocks[0]).toEqual({ type: "heading", level: 1, text: "A Message from the Dean of Yale College" });
    expect(blocks[1]?.type).toBe("paragraph");
    // A no-break space between words becomes a plain space.
    expect(blocks[1]?.text).toMatch(/^Yale College Programs of Study is companion to the roughly 2,000 courses/);
    expect(blocks.at(-1)).toEqual({ type: "paragraph", text: "Dean of Yale College" });
    const text = allText(blocks);
    expect(text).not.toContain("Print Options");
    expect(text).not.toContain("Current Edition");
  });
});

describe("what is removed", () => {
  it("scripts, styles, navigation, site header and footer, side boxes, form controls and ads", () => {
    const html = `<html><head><style>p{}</style><script>var t = Date.now()</script></head><body>
      <header><a href="/">Site name</a></header>
      <nav><a href="/a">Menu</a></nav>
      <main>
        <h1>Real title</h1>
        <p>Real text.</p>
        <aside>Related links</aside>
        <div class="ad">Buy now</div><ins class="adsbygoogle">ad</ins><div id="google_ads_1">ad</div>
        <form><input value="search"><select><option>Pick one</option></select><button>Go</button></form>
        <noscript>Enable JavaScript</noscript>
        <iframe src="https://example.com"></iframe>
      </main>
      <footer>Copyright</footer>
    </body></html>`;
    expect(cleanHtml(html, plain)).toEqual([
      { type: "heading", level: 1, text: "Real title" },
      { type: "paragraph", text: "Real text." },
    ]);
  });

  it("keeps an article's own header and footer", () => {
    const html = "<body><article><header><h2>Course</h2></header><p>About it.</p><footer>Taught in English</footer></article></body>";
    expect(allText(cleanHtml(html, plain))).toBe("Course\nAbout it.\nTaught in English");
  });

  it("drops the site's own extra selectors", () => {
    const site = { selectors: { title: "title", content: "#content", remove: [".crumbs"] } };
    const html = '<div id="content"><div class="crumbs">Home &gt; Here</div><p>Kept</p></div>';
    expect(cleanHtml(html, site)).toEqual([{ type: "paragraph", text: "Kept" }]);
  });
});

describe("the content root", () => {
  it("uses the site's content selector", () => {
    const site = { selectors: { title: "title", content: "#content" } };
    expect(cleanHtml('<div id="menu"><p>Menu</p></div><div id="content"><p>Body</p></div>', site)).toEqual([{ type: "paragraph", text: "Body" }]);
  });

  it("a content selector that matches nothing gives no blocks (the document is then rejected), never the whole page", () => {
    const site = { selectors: { title: "title", content: "#content" } };
    expect(cleanHtml("<body><p>Menu, footer, everything</p></body>", site)).toEqual([]);
  });

  it("without a selector: <main>, else [role=main], else <body>", () => {
    expect(cleanHtml("<body><p>Outside</p><main><p>Inside</p></main></body>", plain)).toEqual([{ type: "paragraph", text: "Inside" }]);
    expect(cleanHtml('<body><p>Outside</p><div role="main"><p>Inside</p></div></body>', plain)).toEqual([{ type: "paragraph", text: "Inside" }]);
    expect(cleanHtml("<body><p>Everything</p></body>", plain)).toEqual([{ type: "paragraph", text: "Everything" }]);
  });
});

describe("blocks", () => {
  it("text directly inside a container becomes a paragraph, closed at the next block-level element", () => {
    const html = '<main><div>Terms: Aut | <a href="/u">Units</a>: 4<h3>Schedule</h3>after the heading</div></main>';
    expect(cleanHtml(html, plain)).toEqual([
      { type: "paragraph", text: "Terms: Aut | Units: 4" },
      { type: "heading", level: 3, text: "Schedule" },
      { type: "paragraph", text: "after the heading" },
    ]);
  });

  it("a <br> separates words; Cheerio's .text() would glue them", () => {
    expect(cleanHtml("<main><p>line one<br>line two</p></main>", plain)).toEqual([{ type: "paragraph", text: "line one line two" }]);
  });

  it("an inline element that wraps block-level ones is read as a container", () => {
    const html = "<main><a href='/x'><h2>Linked heading</h2><p>Linked text</p></a></main>";
    expect(cleanHtml(html, plain)).toEqual([
      { type: "heading", level: 2, text: "Linked heading" },
      { type: "paragraph", text: "Linked text" },
    ]);
  });

  it("lists: one item per line; a nested list's items follow their parent item; <dl> too", () => {
    const html = "<main><ul><li>One<ul><li>One.a</li></ul></li><li>Two</li></ul><ol><li>First</li></ol><dl><dt>Units</dt><dd>4</dd></dl></main>";
    expect(cleanHtml(html, plain)).toEqual([
      { type: "list", text: "One\nOne.a\nTwo" },
      { type: "list", text: "First" },
      { type: "list", text: "Units\n4" },
    ]);
  });

  it("drops empty blocks", () => {
    expect(cleanHtml("<main><p> </p><div>\u200B</div><h2>&nbsp;</h2><ul><li></li></ul><p>x</p></main>", plain)).toEqual([{ type: "paragraph", text: "x" }]);
  });
});

describe("tables (the extra content type)", () => {
  it("a data table with <thead>: header row and rows of cells", () => {
    const html = `<main><table>
      <thead><tr><th>Course</th><th>Credits</th></tr></thead>
      <tbody><tr><td>CMPS 201</td><td>3</td></tr><tr><td>CMPS 202</td><td>3</td></tr></tbody>
    </table></main>`;
    expect(cleanHtml(html, plain)).toEqual([
      {
        type: "table",
        text: "Course | Credits\nCMPS 201 | 3\nCMPS 202 | 3",
        header: ["Course", "Credits"],
        rows: [
          ["CMPS 201", "3"],
          ["CMPS 202", "3"],
        ],
      },
    ]);
  });

  it("a first row of <th> is the header; without one there is no header", () => {
    const withTh = cleanHtml("<main><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table></main>", plain)[0];
    expect(withTh).toMatchObject({ header: ["A", "B"], rows: [["1", "2"]] });
    const tdOnly = cleanHtml("<main><table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table></main>", plain)[0];
    expect(tdOnly).toMatchObject({ header: [], rows: [["A", "B"], ["1", "2"]] });
  });

  it("with no <thead> or <th> row, a first row of wholly bold <td> cells is the header (AUB's SharePoint tables)", () => {
    // As admissions.aspx writes it: <strong> (or a bold style) inside plain <td>, an empty cell, whitespace around.
    const bold = cleanHtml(
      `<main><table><tbody>
        <tr><td> <strong>Applying to</strong> </td><td><strong><span>Minimum SAT</span></strong></td><td style="font-weight&#58;bold;">Notes</td><td>&#160;</td></tr>
        <tr><td><strong>Freshman</strong></td><td>1100</td><td>none</td><td></td></tr>
      </tbody></table></main>`,
      plain,
    )[0];
    expect(bold).toEqual({
      type: "table",
      text: "Applying to | Minimum SAT | Notes | \nFreshman | 1100 | none | ",
      header: ["Applying to", "Minimum SAT", "Notes", ""],
      rows: [["Freshman", "1100", "none", ""]],
    });

    // Not a header: a bold label beside a plain value, a cell only partly bold, bold set back to normal, a <th> in the row.
    for (const firstRow of [
      "<td><strong>Chair</strong></td><td>Abdo George Kadifa</td>",
      "<td><strong>High School Diploma</strong> Based on twelve years</td><td><b>Freshman</b></td>",
      '<td><strong><span style="font-weight:normal">Plain</span></strong></td><td><b>Bold</b></td>',
      "<th>Term</th><td><b>Credits</b></td>",
    ]) {
      const block = cleanHtml(`<main><table><tr>${firstRow}</tr><tr><td>1</td><td>2</td></tr></table></main>`, plain)[0];
      expect(block, firstRow).toMatchObject({ header: [] });
      expect(block?.type === "table" && block.rows).toHaveLength(2);
    }

    // The <thead> rule comes first: a bold first body row stays a row.
    const thead = cleanHtml(
      "<main><table><thead><tr><th>Course</th><th>Credits</th></tr></thead><tr><td><b>CMPS 201</b></td><td><b>3</b></td></tr></table></main>",
      plain,
    )[0];
    expect(thead).toMatchObject({ header: ["Course", "Credits"], rows: [["CMPS 201", "3"]] });
  });

  it("pads short rows so every row has the same width, drops empty rows, and puts the caption first in the text", () => {
    const html = "<main><table><caption>Plan</caption><tr><td>Year 1</td><td>Fall</td><td>Spring</td></tr><tr><td> </td><td></td></tr><tr><td>Total</td></tr></table></main>";
    expect(cleanHtml(html, plain)).toEqual([
      {
        type: "table",
        text: "Plan\nYear 1 | Fall | Spring\nTotal",
        header: [],
        rows: [
          ["Year 1", "Fall", "Spring"],
          ["Total", "", ""],
        ],
      },
    ]);
  });

  it("a cell spanning several rows is repeated into each row it covers, so every value keeps its column (AUB's ccc.aspx)", () => {
    // As ccc.aspx writes it: a faculty cell with rowspan, its majors in the rows below; plus a span in the last column and a spacer row.
    const html = `<main><table><tbody>
      <tr><td rowspan="4"><strong>FAFS</strong></td><td>Agribusiness</td><td>Math SL or HL</td><td rowspan="2">Math AS Level</td></tr>
      <tr><td>Agriculture</td><td>Chemistry SL or HL</td></tr>
      <tr><td> </td><td></td></tr>
      <tr><td>Nutrition</td><td>Biology SL or HL</td><td>Biology AS Level</td></tr>
      <tr><td>FAS</td><td>Computer Science</td><td>Math HL</td><td>Math A Level</td></tr>
    </tbody></table></main>`;
    expect(cleanHtml(html, plain)).toEqual([
      {
        type: "table",
        text: [
          "FAFS | Agribusiness | Math SL or HL | Math AS Level",
          "FAFS | Agriculture | Chemistry SL or HL | Math AS Level",
          "FAFS | Nutrition | Biology SL or HL | Biology AS Level",
          "FAS | Computer Science | Math HL | Math A Level",
        ].join("\n"),
        header: [],
        rows: [
          ["FAFS", "Agribusiness", "Math SL or HL", "Math AS Level"],
          ["FAFS", "Agriculture", "Chemistry SL or HL", "Math AS Level"],
          ["FAFS", "Nutrition", "Biology SL or HL", "Biology AS Level"],
          ["FAS", "Computer Science", "Math HL", "Math A Level"],
        ],
      },
    ]);
  });

  it("layout tables are not tables: one column, one row, wrapping another table, or role=presentation", () => {
    const $ = cheerio.load(`
      <table id="one-column"><tr><td>a</td></tr><tr><td>b</td></tr></table>
      <table id="one-row"><tr><td>Home</td><td>About</td></tr></table>
      <table id="wrapper"><tr><td><table><tr><td>x</td><td>y</td></tr><tr><td>1</td><td>2</td></tr></table></td><td>side</td></tr><tr><td>c</td><td>d</td></tr></table>
      <table id="presentation" role="presentation"><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>
      <table id="data"><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>`);
    const dataTable = (id: string): boolean => isDataTable($, $(`#${id}`).get(0)!);
    expect(dataTable("one-column")).toBe(false);
    expect(dataTable("one-row")).toBe(false);
    expect(dataTable("wrapper")).toBe(false);
    expect(dataTable("presentation")).toBe(false);
    expect(dataTable("data")).toBe(true);
  });

  it("a layout table's cells are read as ordinary content, so nothing is lost", () => {
    const html = "<main><table><tr><td><h2>Box</h2>Some text</td></tr><tr><td>More text</td></tr></table></main>";
    expect(cleanHtml(html, plain)).toEqual([
      { type: "heading", level: 2, text: "Box" },
      { type: "paragraph", text: "Some text" },
      { type: "paragraph", text: "More text" },
    ]);
  });
});

describe("cleanText", () => {
  it("no-break spaces become spaces, zero-width characters go, whitespace collapses, ends are trimmed", () => {
    expect(cleanText("\u200B\u200B General\u00A0Information \u00A0\n\t ")).toBe("General Information");
    expect(cleanText("Th\u200Be Writing")).toBe("The Writing");
  });
});
