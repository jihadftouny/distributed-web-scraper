import { describe, expect, it } from "vitest";

import { EXTRACT_SCHEMA, repairBareKeys, validateExtraction } from "./extract.js";
import { generateContentBody } from "../models/gemini.js";
import { type ChunkContext, formerCodes, instructorsOf, selectorFacts, termOf } from "./facts.js";
import { courseKey, displayCode, instructorKey, instructorName } from "./ontology.js";
import { buildCatalog, resolveCourse } from "./resolve.js";
import { codesIn } from "./retrieve.js";
import { FACT_CHUNKS, graphSourceBudget, HYBRID_CHUNKS } from "./answer.js";
import { extractRequest } from "./pipeline.js";
import { EXTRACT_SYSTEM, EXTRACT_SYSTEM_V2, EXTRACT_SYSTEM_V3, extractSystem } from "./prompts.js";

describe("identity rules (graph/ontology.md)", () => {
  it("one form per course code: spaces and Yale's term letters removed, an upper-case suffix kept", () => {
    expect(displayCode("CPSC 3700a")).toBe("CPSC 3700");
    expect(displayCode("CPSC 1230a or b")).toBe("CPSC 1230");
    expect(displayCode("S&DS1230")).toBe("S&DS 1230");
    expect(displayCode("CS 106A")).toBe("CS 106A");
    expect(displayCode("data structures")).toBeNull();
    expect(courseKey("yale", "CPSC 3700")).toBe("yale:CPSC3700");
  });

  it("an instructor's name without titles; the key ignores case and spaces", () => {
    expect(instructorName("Prof. Maria  Rivera")).toBe("Maria Rivera");
    expect(instructorKey("yale", "Dr. Maria Rivera")).toBe(instructorKey("yale", "maria rivera"));
  });
});

const yale = (titleLine: string, code: string, title: string, text = titleLine): ChunkContext => ({
  chunkId: "1",
  site: "yale",
  documentKey: `https://catalog.yale.edu/ycps/courses/cpsc/#${code}`,
  version: 1,
  versionId: "10",
  url: "https://catalog.yale.edu/ycps/courses/cpsc/",
  title,
  courseCode: code,
  titleLine,
  subjectTitle: "Computer Science (CPSC)",
  text,
});

describe("selector facts: Phase 1's fields, no model call", () => {
  it("a Yale title line gives the course, its department, its instructors with the term, and its cross-listings", () => {
    const facts = selectorFacts(yale("CPSC 1230a / PLSC 3508a, YData: An Introduction to Data Science John Lafferty and Staff", "CPSC 1230", "YData: An Introduction to Data Science"));
    const edges = facts.filter((f) => f.kind === "edge").map((f) => (f.kind === "edge" ? `${f.from.key} ${f.type} ${f.to.key} ${JSON.stringify(f.props)}` : ""));
    expect(edges).toEqual([
      'yale:CPSC1230 BELONGS_TO yale:CPSC {}',
      'yale:CPSC1230 CROSS_LISTED_AS yale:PLSC3508 {}',
      'yale:PLSC3508 BELONGS_TO yale:PLSC {}',
      'yale:john lafferty TEACHES yale:CPSC1230 {"term":"fall"}',
      "yale:john lafferty MEMBER_OF yale:CPSC {}",
    ]);
    expect(facts.every((f) => f.method === "selector" && f.span.startsWith("CPSC 1230a"))).toBe(true);
    const dept = facts.find((f) => f.kind === "edge" && f.type === "BELONGS_TO");
    expect(dept?.kind === "edge" && dept.to.name).toBe("Computer Science");
  });

  it("no instructors outside Yale (ADR-025), and nothing for a page that isn't a course", () => {
    const stanford = { ...yale("", "CS 229", "Machine Learning"), site: "stanford", titleLine: null };
    expect(selectorFacts(stanford).some((f) => f.kind === "edge" && f.type === "TEACHES")).toBe(false);
    expect(selectorFacts({ ...stanford, courseCode: null })).toEqual([]);
  });

  it("reads terms, instructors and old numbers", () => {
    expect([termOf("CPSC 3700a"), termOf("CPSC 3700b"), termOf("CPSC 1230a or b"), termOf("CPSC 4900")]).toEqual(["fall", "spring", "none", "none"]);
    expect(instructorsOf("NURS 5170a, Care of Adult Patient I Sandy Cayo, Laura Andrews, and Cecrystal Umeugo", "Care of Adult Patient I")).toEqual(["Sandy Cayo", "Laura Andrews", "Cecrystal Umeugo"]);
    expect(formerCodes("Writing of prose. Formerly ENGL 450. Application open.")).toEqual(["ENGL 450"]);
    expect(formerCodes("Formerly CPSC 200 or 201.")).toEqual(["CPSC 200", "CPSC 201"]);
  });
});

describe("validating the model's extraction (the brief: invalid output is rejected and logged)", () => {
  const text = "CPSC 3700 Introduction to AI. Covers search and planning. Prerequisites: CPSC 2020 or MATH 2440 and CPSC 2230. The Minor in Data Science requires CPSC 2230.";
  const ctx = { site: "yale", text };

  it("keeps valid nodes and edges, with their ends typed by the ontology", () => {
    const reply = {
      nodes: [{ type: "Program", name: "Minor in Data Science", kind: "minor", span: "The Minor in Data Science" }],
      edges: [
        { type: "REQUIRES", from: "CPSC 3700", to: "CPSC 2230", kind: "required", span: "Prerequisites: CPSC 2020 or MATH 2440 and CPSC 2230" },
        { type: "COVERS", from: "CPSC 3700", to: "Search", span: "Covers search and planning" },
        { type: "PROGRAM_REQUIRES", from: "Minor in Data Science", to: "CPSC 2230", kind: "required", span: "The Minor in Data Science requires CPSC 2230" },
      ],
    };
    const { facts, rejected } = validateExtraction(JSON.stringify(reply), ctx);
    expect(rejected).toEqual([]);
    expect(facts.map((f) => (f.kind === "edge" ? `${f.from.key} ${f.type} ${f.to.key}` : `${f.node.type} ${f.node.key}`))).toEqual([
      "Program yale:minor in data science",
      "yale:CPSC3700 REQUIRES yale:CPSC2230",
      "yale:CPSC3700 COVERS search",
      "yale:minor in data science PROGRAM_REQUIRES yale:CPSC2230",
    ]);
  });

  it("rejects, with a reason, every item outside the ontology or without real provenance", () => {
    const reply = {
      nodes: [{ type: "Professor", name: "X", span: "CPSC 3700" }, { type: "Instructor", name: "Jane Roe", span: "CPSC 3700" }],
      edges: [
        { type: "PREREQUISITE_OF", from: "CPSC 2230", to: "CPSC 3700", span: "CPSC 2230" },
        { type: "TEACHES", from: "Jane Roe", to: "CPSC 3700", span: "CPSC 3700" },
        { type: "REQUIRES", from: "CPSC 3700", to: "linear algebra", span: "CPSC 3700" },
        { type: "REQUIRES", from: "CPSC 3700", to: "CPSC 2230", kind: "maybe", span: "CPSC 2230" },
        { type: "REQUIRES", from: "CPSC 3700", to: "CPSC 2230", span: "Prerequisite: an invented sentence" },
        { type: "PROGRAM_REQUIRES", from: "Major in Physics", to: "CPSC 2230", span: "CPSC 2230" },
      ],
    };
    const { facts, rejected } = validateExtraction(JSON.stringify(reply), ctx);
    expect(facts).toEqual([]);
    expect(rejected.map((r) => r.reason)).toEqual([
      'node type "Professor" is not in the ontology',
      "Instructor comes from Phase 1's fields, not the model (ADR-025)",
      'relation "PREREQUISITE_OF" is not in the ontology',
      "TEACHES comes from Phase 1's fields, not the model",
      'REQUIRES: to "linear algebra" is not a course code',
      'REQUIRES kind "maybe" is not one of required, recommended',
      "span is not in the chunk",
      'PROGRAM_REQUIRES: from program "Major in Physics" is not listed among the nodes',
    ]);
  });

  it("rejects a reply that isn't JSON as a whole", () => {
    expect(validateExtraction("Sure! Here are the facts", ctx).rejected[0]!.reason).toMatch(/not a JSON object/);
  });
});

describe("Yale's renumbering (entity resolution, ADR-025)", () => {
  const catalog = buildCatalog(
    ["CPSC 2010a, Introduction to Computer Science Alex Lew", "CPSC 2230b, Data Structures and Programming Techniques Ozan Erat", "CPSC 3650a, Algorithms Staff"],
    [{ code: "CPSC 3650", text: "Paradigms for algorithmic problem solving. Formerly CPSC 365." }],
  );

  it("an exact code wins; \"Formerly\" is certain; adding a 0 is loose (hand-checked); otherwise the old code stays", () => {
    expect(resolveCourse("yale", "CPSC 2230", catalog)).toEqual({ code: "CPSC 2230" });
    expect(resolveCourse("yale", "CPSC 365", catalog)).toMatchObject({ code: "CPSC 3650", merge: { rule: "formerly", certain: true, fromKey: "yale:CPSC365", toKey: "yale:CPSC3650" } });
    expect(resolveCourse("yale", "CPSC 201", catalog)).toMatchObject({ code: "CPSC 2010", merge: { rule: "add-a-0", certain: false } });
    expect(resolveCourse("yale", "CPSC 999", catalog)).toEqual({ code: "CPSC 999" });
    expect(resolveCourse("aub", "CMPS 201", catalog)).toEqual({ code: "CMPS 201" });
  });

  it("an old code claimed by two courses is not merged", () => {
    const twice = buildCatalog([], [
      { code: "ENGL 4500", text: "Formerly ENGL 450." },
      { code: "ENGL 4501", text: "Formerly ENGL 450." },
    ]);
    expect(twice.formerly.has("ENGL 450")).toBe(false);
  });
});

describe("graph retrieval helpers", () => {
  it("reads the course codes a question writes, the subject carried over", () => {
    expect(codesIn("Yale's CPSC 2230 comes after CPSC 2000 or 2010. What about MATH 244?")).toEqual(["CPSC 2230", "CPSC 2000", "CPSC 2010", "MATH 244"]);
  });
});

describe("extraction request: the thinking setting (GEMINI_EXTRACT_THINKING)", () => {
  const ctx = yale("CPSC 3700a, Artificial Intelligence", "CPSC 3700", "Artificial Intelligence", "Prerequisite: CPSC 2230.");
  it("carries lowestThinking only when the setting is lowest", () => {
    expect(extractRequest(ctx)).not.toHaveProperty("lowestThinking");
    expect(extractRequest(ctx, "default")).not.toHaveProperty("lowestThinking");
    expect(extractRequest(ctx, "lowest")).toMatchObject({ system: EXTRACT_SYSTEM, json: true, lowestThinking: true });
  });
});

describe("extraction request: the prompt version (GEMINI_EXTRACT_PROMPT)", () => {
  const ctx = yale("CPSC 3700a, Artificial Intelligence", "CPSC 3700", "Artificial Intelligence", "Prerequisite: CPSC 2230.");
  it("sends version 1 unless version 2 is asked for", () => {
    expect(extractRequest(ctx).system).toBe(EXTRACT_SYSTEM);
    expect(extractRequest(ctx, "default", 1).system).toBe(EXTRACT_SYSTEM);
    expect(extractRequest(ctx, "default", 2).system).toBe(EXTRACT_SYSTEM_V2);
    expect(extractSystem()).toBe(EXTRACT_SYSTEM);
  });
  it("version 2 is version 1 with the span rule for every edge and table rows (and nothing else lost)", () => {
    expect(EXTRACT_SYSTEM_V2).not.toBe(EXTRACT_SYSTEM);
    expect(EXTRACT_SYSTEM_V2).toContain("EVERY edge has its own");
    expect(EXTRACT_SYSTEM_V2).toContain("the row is the supporting sentence");
    expect(EXTRACT_SYSTEM_V2).not.toContain("4. \"span\" is copied word for word");
    for (const kept of ["PROGRAM_REQUIRES: Program -> Course", "5. The chunk's own course", "7. Nothing to extract"]) expect(EXTRACT_SYSTEM_V2).toContain(kept);
  });
  it("version 3 is version 2 plus the requirement-list rule (every elective its own edge)", () => {
    expect(extractRequest(ctx, "default", 3).system).toBe(EXTRACT_SYSTEM_V3);
    expect(EXTRACT_SYSTEM_V3.startsWith(EXTRACT_SYSTEM_V2.slice(0, EXTRACT_SYSTEM_V2.indexOf("7. Nothing to extract")))).toBe(true);
    expect(EXTRACT_SYSTEM_V3).toContain("8. Requirement lists: EVERY course a program lists is its own PROGRAM_REQUIRES edge");
    expect(EXTRACT_SYSTEM_V3).toContain('"choose N from"');
    expect(EXTRACT_SYSTEM_V2).not.toContain("8. Requirement lists");
    expect(EXTRACT_SYSTEM_V3.endsWith(EXTRACT_SYSTEM_V2.slice(EXTRACT_SYSTEM_V2.indexOf("Reply with one JSON object")))).toBe(true);
  });
});

describe("valid JSON for extraction (ADR-028): the response schema and the bare-key repair", () => {
  const ctx = yale("CPSC 3700a, Artificial Intelligence", "CPSC 3700", "Artificial Intelligence", "Prerequisite: CPSC 2230. Topics include search and planning.");

  it("every extraction request carries the schema, and the Gemini body sends it as responseSchema with the JSON type", () => {
    for (const r of [extractRequest(ctx), extractRequest(ctx, "lowest"), extractRequest(ctx, "default", 2)]) expect(r.schema).toBe(EXTRACT_SCHEMA);
    const body = generateContentBody(extractRequest(ctx), "gemini-3.5-flash-lite") as { generationConfig: Record<string, unknown> };
    expect(body.generationConfig).toMatchObject({ temperature: 0, responseMimeType: "application/json", responseSchema: EXTRACT_SCHEMA });
    // Requests with no schema (answers, the judge) are sent as before.
    expect(generateContentBody({ system: "s", prompt: "p", json: true }, "gemini-3.5-flash-lite")).not.toHaveProperty("generationConfig.responseSchema");
  });

  it("the schema fixes the shape only: type names are free strings, so the validator still refuses one outside the ontology", () => {
    expect(JSON.stringify(EXTRACT_SCHEMA)).not.toContain("enum");
  });

  it("quotes a known key that lost its quotes at a line start, and nothing else", () => {
    const raw = '{\n  "nodes": [\n    {\n      "type": "Topic",\n      "name": "search",\n      span: "search"\n    },\n    {\n      "type": "Topic",\n      "name": "planning",\n      span": "planning"\n    }\n  ],\n  "edges": []\n}';
    const { text, fixed } = repairBareKeys(raw);
    expect(fixed).toBe(2);
    expect(JSON.parse(text)).toMatchObject({ nodes: [{ span: "search" }, { span: "planning" }] });
    // Inside a value, and an unknown key: untouched.
    expect(repairBareKeys('{\n  "span": "Prerequisite: span: CPSC 2230",\n  extra: 1\n}')).toMatchObject({ fixed: 0 });
  });

  it("a reply that is JSON only after the repair is validated as usual and says how many keys it quoted; good JSON is untouched", () => {
    const raw = '{\n  "nodes": [\n    {\n      "type": "Topic",\n      "name": "search",\n      span: "Topics include search and planning."\n    }\n  ],\n  "edges": []\n}';
    const v = validateExtraction(raw, ctx);
    expect(v).toMatchObject({ repairedKeys: 1, rejected: [] });
    expect(v.facts).toHaveLength(1);
    expect(validateExtraction(JSON.stringify({ nodes: [], edges: [] }), ctx)).not.toHaveProperty("repairedKeys");
    // Still broken after the repair (nodes keyed by type): refused as before.
    expect(validateExtraction('{\n  "nodes": [\n    {"type": "Topic"}\n  ],\n  Program: {}\n}', ctx).rejected[0]!.reason).toBe("the reply is not a JSON object with nodes and edges");
  });
});

describe("graph source budget (decision C5: 8 vs 12 sources)", () => {
  it("the default k of 8 keeps 8 fact chunks and 5 hybrid chunks", () => {
    expect(graphSourceBudget()).toEqual({ factChunks: FACT_CHUNKS, hybridChunks: HYBRID_CHUNKS });
    expect(graphSourceBudget(8)).toEqual({ factChunks: 8, hybridChunks: 5 });
  });
  it("k = 12 gives 12 fact chunks and 8 hybrid ones (same ratio, rounded)", () => {
    expect(graphSourceBudget(12)).toEqual({ factChunks: 12, hybridChunks: 8 });
  });
  it("never goes below one of each", () => {
    expect(graphSourceBudget(1)).toEqual({ factChunks: 1, hybridChunks: 1 });
  });
});
