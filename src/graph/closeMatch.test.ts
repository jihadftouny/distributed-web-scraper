import { describe, expect, it } from "vitest";

import { checkSpan, closeWords, sentencesOf, spanMatchMode } from "./closeMatch.js";
import { recheckItem } from "./closeRecheck.js";
import { validateExtraction } from "./extract.js";
import type { Fact } from "./facts.js";

const chunk = [
  "English Literature: A minimum grade of C+ in ENGL 203, 204, and one of ENGL 205, 207, and 209 (formerly 201).",
  "| ARCH 243 | Building Construction II | 3 |",
  "Prerequisites: CPSC 2230 and familiarity with probability. Recommended: CPSC 2020.",
].join("\n");

describe("decision C6: the close rule for the supporting sentence", () => {
  it("GRAPH_SPAN_MATCH is close unless exact is asked for (ADR-033, kept after the measurement)", () => {
    expect(spanMatchMode(undefined)).toBe("close");
    expect(spanMatchMode("")).toBe("close");
    expect(spanMatchMode("exact")).toBe("exact");
    expect(() => spanMatchMode("loose")).toThrow(/exact or close/);
  });

  it("words drop case, punctuation, '...' and table pipes; sentences split at line breaks and after . ! ? ; : and a space", () => {
    expect(closeWords("| ARCH 243 | Building ... Construction II |")).toEqual(["arch", "243", "building", "construction", "ii"]);
    expect(sentencesOf("One. Two; three\nfour (e.g. five)")).toEqual(["One.", "Two;", "three", "four (e.g.", "five)"]);
  });

  it("exact: only the words as written (today's rule, unchanged)", () => {
    expect(checkSpan("Prerequisites: CPSC 2230", chunk, "exact")).toEqual({ ok: true, how: "exact" });
    expect(checkSpan("ARCH 243 Building Construction II 3", chunk, "exact")).toEqual({ ok: false });
  });

  it("close: 80% of the span's words in one sentence passes, and that sentence is given back", () => {
    const row = checkSpan("ARCH 243 Building Construction II 3", chunk, "close");
    expect(row).toMatchObject({ ok: true, how: "close", sentence: "| ARCH 243 | Building Construction II | 3 |", share: 1 });
    expect(checkSpan("ENGL 207", chunk, "close")).toMatchObject({ ok: true, how: "close", share: 1 });
    // 2 of 5 words: under 80%.
    expect(checkSpan("CPSC 2230 requires linear algebra", chunk, "close").ok).toBe(false);
    // Words from two sentences don't add up ("Prerequisites:" ends a sentence at its colon).
    expect(checkSpan("CPSC 2230 and familiarity with probability recommended", chunk, "close")).toMatchObject({ ok: true, share: 6 / 7 });
    expect(checkSpan("probability recommended building construction", chunk, "close").ok).toBe(false);
  });

  it("the validator: exact by default refuses a reworded span; close keeps it with the page's sentence as its evidence", () => {
    const reply = JSON.stringify({ nodes: [{ type: "Course", code: "ARCH 243", title: "Building Construction II", span: "ARCH 243 Building Construction II 3" }], edges: [] });
    const exact = validateExtraction(reply, { site: "aub", text: chunk }, "exact");
    expect(exact.facts).toHaveLength(0);
    expect(exact.rejected.map((r) => r.reason)).toEqual(["span is not in the chunk"]);
    const close = validateExtraction(reply, { site: "aub", text: chunk }, "close");
    expect(close.closeMatched).toBe(1);
    expect(close.facts[0]).toMatchObject({ kind: "node", span: "| ARCH 243 | Building Construction II | 3 |" });
  });

  it("a stored rejection re-checked: a program's edge is read with the program the cached reply declared", () => {
    const program: Fact = { kind: "node", node: { type: "Program", key: "aub:english literature", name: "English Literature", alias: "English Literature", props: { kind: "major" } }, span: "English Literature", method: "llm" };
    const item = { type: "PROGRAM_REQUIRES", from: "English Literature", to: "ENGL 207", kind: "elective", span: "ENGL 207" };
    const out = recheckItem(item, [program], { site: "aub", text: chunk });
    expect(out?.fact).toMatchObject({ kind: "edge", type: "PROGRAM_REQUIRES", props: { kind: "elective" }, span: "A minimum grade of C+ in ENGL 203, 204, and one of ENGL 205, 207, and 209 (formerly 201)." });
    // Without the program declared, the edge still fails (for another reason), so nothing is admitted.
    expect(recheckItem(item, [], { site: "aub", text: chunk })).toBeNull();
    // An item that passes exactly was never a span rejection: not admitted here.
    expect(recheckItem({ ...item, span: "ENGL 203, 204" }, [program], { site: "aub", text: chunk })).toBeNull();
  });
});
