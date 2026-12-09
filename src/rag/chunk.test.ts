import { describe, expect, it } from "vitest";

import { chunkDocument, estimateTokens, sentencesOf, sentenceWindows, tableToMarkdown, type SourceBlock } from "./chunk.js";

/** ADR-022. Expected sizes come from the rules (500 / 200 / 1,500 tokens at about 4 characters each), not from running the code. */

const p = (text: string): SourceBlock => ({ type: "paragraph", level: null, text, header: null, rows: null });
const h = (level: number, text: string): SourceBlock => ({ type: "heading", level, text, header: null, rows: null });
const table = (header: string[], rows: string[][]): SourceBlock => ({ type: "table", level: null, text: rows.map((r) => r.join(" | ")).join("\n"), header, rows });
/** n sentences of about 10 tokens each (40 characters). */
const sentences = (n: number, word = "Topic") => Array.from({ length: n }, (_, i) => `${word} sentence ${String(i).padStart(3, "0")} covers search here.`).join(" ");

describe("estimateTokens", () => {
  it("is about one token per 4 characters", () => {
    expect(estimateTokens("x".repeat(400))).toBe(100);
  });
});

describe("sentences and windows", () => {
  it("cuts at sentence ends and at line breaks", () => {
    expect(sentencesOf("One. Two? Three!\nFour")).toEqual(["One.", "Two?", "Three!", "Four"]);
  });

  it("starts each window with the last sentence(s) of the one before, and keeps each under the budget", () => {
    const windows = sentenceWindows(sentences(30), 100);
    expect(windows.length).toBeGreaterThan(3);
    for (const w of windows) expect(estimateTokens(w)).toBeLessThanOrEqual(100);
    for (let i = 1; i < windows.length; i++) {
      const lastOfPrevious = sentencesOf(windows[i - 1]!).at(-1)!;
      expect(windows[i]!.startsWith(sentencesOf(windows[i]!)[0]!)).toBe(true);
      expect(sentencesOf(windows[i]!)).toContain(lastOfPrevious);
    }
  });
});

describe("chunkDocument, setting 1", () => {
  it("keeps a course that fits as one chunk, its code and title on the context line", () => {
    const chunks = chunkDocument({ title: "Introduction to Computer Science", courseCode: "CPSC 2010", blocks: [p("CPSC 2010a, Introduction to Computer Science  Jane Roe"), p("Problem solving with programs.")] }, 1);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text.split("\n")[0]).toBe("CPSC 2010 Introduction to Computer Science");
    expect(chunks[0]!.text).toContain("Problem solving with programs.");
    expect(chunks[0]!.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("cuts a long course into pieces of at most 500 tokens, each repeating the course's line", () => {
    const chunks = chunkDocument({ title: "Long Course", courseCode: "CPSC 4000", blocks: [p(sentences(120))] }, 1);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.tokenCount).toBeLessThanOrEqual(500);
      expect(c.text.startsWith("CPSC 4000 Long Course\n\n")).toBe(true);
    }
  });

  it("splits a page on its headings, with the heading path on each chunk", () => {
    const chunks = chunkDocument({ title: "Computer Science", courseCode: null, blocks: [h(1, "Computer Science"), p("Intro text."), h(2, "Requirements"), p("Twelve courses."), h(3, "Electives"), p("Pick three.")] }, 1);
    expect(chunks.map((c) => c.headingPath)).toEqual([["Computer Science"], ["Computer Science", "Requirements"], ["Computer Science", "Requirements", "Electives"]]);
    // A first heading equal to the title isn't repeated on the context line.
    expect(chunks[2]!.text.split("\n")[0]).toBe("Computer Science > Requirements > Electives");
  });

  it("groups small blocks under one heading into one chunk", () => {
    const chunks = chunkDocument({ title: "Page", courseCode: null, blocks: [h(2, "A"), p("One."), p("Two."), p("Three.")] }, 1);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toContain("One.\n\nTwo.\n\nThree.");
  });

  it("keeps a table whole, as Markdown, never cut mid-row", () => {
    const rows = Array.from({ length: 40 }, (_, i) => [`CMPS ${200 + i}`, `Course ${i}`, "3"]);
    const chunks = chunkDocument({ title: "Minor", courseCode: null, blocks: [h(2, "Required courses"), table(["Code", "Title", "Credits"], rows)] }, 1);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toContain("| Code | Title | Credits |\n| --- | --- | --- |\n| CMPS 200 | Course 0 | 3 |");
  });

  it("splits a table over 1,500 tokens by rows: the header row and a caption in every piece", () => {
    const rows = Array.from({ length: 400 }, (_, i) => [`CMPS ${1000 + i}`, `A course title number ${i}`, "3"]);
    const chunks = chunkDocument({ title: "Catalog", courseCode: null, blocks: [h(2, "All courses"), table(["Code", "Title", "Credits"], rows)] }, 1);
    expect(chunks.length).toBeGreaterThan(1);
    let total = 0;
    for (const c of chunks) {
      expect(c.tokenCount).toBeLessThanOrEqual(1_500);
      expect(c.text).toContain("| Code | Title | Credits |");
      expect(c.text).toMatch(/Table under "Catalog > All courses", rows \d+ to \d+ of 400/);
      total += c.text.split("\n").filter((l) => /^\| CMPS/.test(l)).length;
    }
    expect(total).toBe(400);
  });

  it("never makes a chunk over 1,500 tokens", () => {
    const blocks = [h(2, "Huge"), p(sentences(600)), p("x".repeat(9_000))];
    for (const c of chunkDocument({ title: "Big", courseCode: null, blocks }, 1)) expect(c.tokenCount).toBeLessThanOrEqual(1_500);
  });
});

describe("chunkDocument, setting 2 (200-token pieces)", () => {
  it("cuts a course of about 300 tokens into two or more pieces, where setting 1 keeps one", () => {
    const course = { title: "Machine Learning", courseCode: "CPSC 4810", blocks: [p(sentences(30))] };
    expect(chunkDocument(course, 1)).toHaveLength(1);
    const pieces = chunkDocument(course, 2);
    expect(pieces.length).toBeGreaterThanOrEqual(2);
    for (const c of pieces) expect(c.tokenCount).toBeLessThanOrEqual(200);
  });
});

describe("tableToMarkdown", () => {
  it("escapes pipes in cells and writes rows only when there is no header", () => {
    expect(tableToMarkdown(["a"], [["x|y"]])).toBe("| a |\n| --- |\n| x\\|y |");
    expect(tableToMarkdown([], [["1", "2"]])).toBe("| 1 | 2 |");
  });
});
