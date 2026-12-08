import { describe, expect, it } from "vitest";

import { checkAnswer, missingSites, questionScope, REFUSAL, withEverySite } from "./answer.js";
import type { PromptSource } from "./prompts.js";
import { dropSameText, orQuery, reciprocalRankFusion, type RetrievedChunk } from "./retrieve.js";

const sources: PromptSource[] = [
  { n: 1, url: "https://catalog.yale.edu/ycps/courses/cpsc/", title: "Introduction to Computer Science", text: "CPSC 2010 Introduction to Computer Science\n\nPrerequisite: CPSC 1230. Taught by Jane Roe." },
  { n: 2, url: "https://explorecourses.stanford.edu/search?q=CS", title: "Machine Learning", text: "CS 229 Machine Learning\n\nTopics include supervised learning." },
];
const ids = ["11", "22"];

describe("checkAnswer (cited answers and refusals)", () => {
  it("keeps valid citations with their verified snippets", () => {
    const out = checkAnswer(JSON.stringify({ refused: false, answer: "CPSC 2010 requires CPSC 1230 [1].", citations: [{ source: 1, snippet: "Prerequisite: CPSC 1230." }] }), sources, ids);
    expect(out.refused).toBe(false);
    expect(out.citations).toEqual([{ n: 1, url: sources[0]!.url, title: sources[0]!.title, snippet: "Prerequisite: CPSC 1230.", snippetVerified: true, chunkId: "11" }]);
  });

  it("removes a citation to a source that wasn't retrieved, from the text and the list", () => {
    const out = checkAnswer(JSON.stringify({ refused: false, answer: "CS 229 covers supervised learning [2][7].", citations: [{ source: 2, snippet: "supervised learning" }, { source: 7, snippet: "made up" }] }), sources, ids);
    expect(out.answer).toBe("CS 229 covers supervised learning [2].");
    expect(out.citations.map((c) => c.n)).toEqual([2]);
    expect(out.removedCitations).toEqual([7]);
  });

  it("replaces a snippet that isn't in its source with the source's own words", () => {
    const out = checkAnswer(JSON.stringify({ refused: false, answer: "Roe teaches it [1].", citations: [{ source: 1, snippet: "Professor Roe teaches every fall" }] }), sources, ids);
    expect(out.citations[0]!.snippetVerified).toBe(false);
    expect(sources[0]!.text).toContain(out.citations[0]!.snippet.replace(/\.\.\.$/, ""));
  });

  it("refuses when the model refuses, when no valid citation is left, and when the reply isn't JSON", () => {
    expect(checkAnswer(JSON.stringify({ refused: true, answer: "", citations: [] }), sources, ids)).toMatchObject({ refused: true, answer: REFUSAL });
    expect(checkAnswer(JSON.stringify({ refused: false, answer: "Tuition is $60,000 [9].", citations: [{ source: 9, snippet: "x" }] }), sources, ids)).toMatchObject({ refused: true, removedCitations: [9] });
    expect(checkAnswer("Tuition is high.", sources, ids)).toMatchObject({ refused: true });
  });
});

describe("withEverySite (multi-source answers)", () => {
  const chunk = (id: string, site: string, hash = id): RetrievedChunk => ({ chunkId: id, site, documentKey: id, version: 1, url: `https://${site}/`, title: id, headingPath: [], text: id, contentHash: hash, vectorRank: 1, keywordRank: null, score: 1 });
  it("names the sites with no chunk in the top k", () => {
    expect(missingSites([chunk("a1", "yale")], ["aub", "stanford", "yale"])).toEqual(["aub", "stanford"]);
  });

  it("adds the best two chunks of each missing site's own search, never a text already given", () => {
    const top = [chunk("a1", "yale"), chunk("a2", "yale")];
    const stanford = [chunk("b1", "stanford", "a1"), chunk("b2", "stanford"), chunk("b3", "stanford"), chunk("b4", "stanford")];
    expect(withEverySite(top, [stanford]).map((c) => c.chunkId)).toEqual(["a1", "a2", "b2", "b3"]);
  });
});

describe("dropSameText (cross-listed copies)", () => {
  it("keeps the best-ranked copy of each text", () => {
    const rows = [{ id: "1", contentHash: "x" }, { id: "2", contentHash: "y" }, { id: "3", contentHash: "x" }];
    expect(dropSameText(rows).map((r) => r.id)).toEqual(["1", "2"]);
  });
});

describe("retrieval helpers", () => {
  it("joins a question's words with OR for the keyword search", () => {
    expect(orQuery("What are the prerequisites for CPSC 2010?")).toBe("What | are | the | prerequisites | for | CPSC | 2010");
  });

  it("fuses ranked lists by reciprocal rank (1 / (60 + rank)), summed over the lists", () => {
    const fused = reciprocalRankFusion([
      ["a", "b"],
      ["b", "c"],
    ]);
    // b: 1/62 + 1/61; a: 1/61; c: 1/62.
    expect(fused.map((f) => f.id)).toEqual(["b", "a", "c"]);
    expect(fused[0]!.score).toBeCloseTo(1 / 62 + 1 / 61, 10);
    expect(fused[0]!.ranks).toEqual([2, 1]);
  });
});

describe("questionScope (ADR-026: which universities a question is searched in)", () => {
  const sites = ["aub", "stanford", "yale"];
  it("a question naming one university searches that one only", () => {
    expect(questionScope("Which AUB programs require a course in data structures?", undefined, sites)).toMatchObject({ site: "aub", sites: ["aub"] });
  });
  it("a question naming two gives each of them a place, and no other", () => {
    expect(questionScope("What data science courses do Yale and Stanford offer?", undefined, sites)).toMatchObject({ sites: ["stanford", "yale"] });
  });
  it("no university named: every site; a site filter given: that site", () => {
    expect(questionScope("What are the prerequisites for CPSC 3700?", undefined, sites)).toMatchObject({ sites });
    expect(questionScope("Which AUB programs need CMPS 201?", "yale", sites)).toMatchObject({ site: "yale" });
  });
});
