import { describe, expect, it } from "vitest";

import { bracketLayout } from "./bracketLayout";
import { columnHeader } from "./components/BracketDrawing";
import type { GraphEdge, GraphNode } from "./types";

const node = (id: string, type = "Course"): GraphNode => ({ id, type, key: id, name: id, props: {}, depth: 1 });
let n = 0;
const req = (src: string, dst: string): GraphEdge => ({ id: `e${++n}`, type: "REQUIRES", src, dst, props: {}, evidence: null, sources: [] });
const link = (type: string, src: string, dst: string): GraphEdge => ({ id: `e${++n}`, type, src, dst, props: {}, evidence: null, sources: [] });
const column = (l: ReturnType<typeof bracketLayout>, key: string) => l.columns.find((c) => c.key === key);
const names = (l: ReturnType<typeof bracketLayout>, key: string) => column(l, key)?.shown.map((b) => b.node.name) ?? [];

describe("the Graph page's bracket layout", () => {
  // CPSC 4370 at 3 hops: 4370 requires 2230; 2230 requires 2000 and 2010; both require 100 and 112.
  const chain = {
    nodes: ["4370", "2230", "2000", "2010", "100", "112"].map((id) => node(id)),
    edges: [req("4370", "2230"), req("2230", "2000"), req("2230", "2010"), req("2000", "100"), req("2000", "112"), req("2010", "100"), req("2010", "112")],
  };

  it("puts prerequisites on the left, one column per hop, and each shared prerequisite once with its lines merging", () => {
    const l = bracketLayout(chain.nodes, chain.edges, "4370", 3);
    expect(names(l, "centre")).toEqual(["4370"]);
    expect(names(l, "left-1")).toEqual(["2230"]);
    expect(names(l, "left-2")).toEqual(["2000", "2010"]);
    expect(names(l, "left-3")).toEqual(["100", "112"]);
    expect(l.boxes.size).toBe(6);
    expect(l.lines.filter((e) => e.dst === "100").map((e) => e.src).sort()).toEqual(["2000", "2010"]);
    expect(l.reach).toEqual({ left: 3, right: 0 });
    // Left of the centre, further hops further left.
    expect(column(l, "left-3")!.x).toBeLessThan(column(l, "left-2")!.x);
    expect(column(l, "left-1")!.x).toBeLessThan(column(l, "centre")!.x);
  });

  it("stops at the depth asked for", () => {
    const l = bracketLayout(chain.nodes, chain.edges, "4370", 1);
    expect(names(l, "left-1")).toEqual(["2230"]);
    expect(column(l, "left-2")).toBeUndefined();
    expect(l.lines.map((e) => `${e.src}>${e.dst}`)).toEqual(["4370>2230"]);
  });

  it("puts what the course unlocks on the right, and a course at two distances in its nearest column", () => {
    const l = bracketLayout(chain.nodes, chain.edges, "2000", 2);
    expect(names(l, "left-1")).toEqual(["100", "112"]);
    expect(names(l, "right-1")).toEqual(["2230"]);
    expect(names(l, "right-2")).toEqual(["4370"]);
    expect(column(l, "right-1")!.x).toBeGreaterThan(column(l, "centre")!.x);
    const short = bracketLayout([node("c"), node("a"), node("b")], [req("c", "a"), req("a", "b"), req("c", "b")], "c", 2);
    expect(names(short, "left-1")).toEqual(["a", "b"]);
    expect(column(short, "left-2")).toBeUndefined();
  });

  it("draws a course found on both sides once, on the left, marked", () => {
    const l = bracketLayout([node("c"), node("p")], [req("c", "p"), req("p", "c")], "c", 1);
    expect(names(l, "left-1")).toEqual(["p"]);
    expect(column(l, "right-1")).toBeUndefined();
    expect(l.boxes.get("p")!.both).toBe(true);
  });

  it("caps a long column and counts the rest until it is opened", () => {
    const unlockers = Array.from({ length: 12 }, (_, i) => node(`u${String(i).padStart(2, "0")}`));
    const edges = unlockers.map((u) => req(u.id, "c"));
    const capped = bracketLayout([node("c"), ...unlockers], edges, "c", 1);
    expect(column(capped, "right-1")!.shown).toHaveLength(10);
    expect(column(capped, "right-1")!.hidden).toBe(2);
    expect(capped.lines).toHaveLength(10);
    const opened = bracketLayout([node("c"), ...unlockers], edges, "c", 1, new Set(["right-1"]));
    expect(column(opened, "right-1")!.shown).toHaveLength(12);
    expect(column(opened, "right-1")!.hidden).toBe(0);
  });

  it("orders a column by the courses it connects to, so merging lines barely cross", () => {
    // c requires a and z; a requires y; z requires b. By name, hop 2 would be b, y; by position it is y (under a), b (under z).
    const l = bracketLayout(["c", "a", "z", "y", "b"].map((id) => node(id)), [req("c", "a"), req("c", "z"), req("a", "y"), req("z", "b")], "c", 2);
    expect(names(l, "left-1")).toEqual(["a", "z"]);
    expect(names(l, "left-2")).toEqual(["y", "b"]);
  });

  it("puts the centre's other links in the band, one hop, grouped by type, programs first; the same input gives the same picture", () => {
    const nodes = [node("c"), node("BS CS", "Program"), node("BA CS", "Program"), node("graphs", "Topic"), node("CS", "Department"), node("x")];
    const edges = [link("PROGRAM_REQUIRES", "BS CS", "c"), link("PROGRAM_REQUIRES", "BA CS", "c"), link("COVERS", "c", "graphs"), link("BELONGS_TO", "c", "CS"), req("c", "x"), link("COVERS", "x", "graphs")];
    const l = bracketLayout(nodes, edges, "c", 1);
    expect(l.band.map((g) => g.type)).toEqual(["Program", "Topic", "Department"]);
    expect(l.band[0]!.items.map((i) => i.node.name)).toEqual(["BA CS", "BS CS"]);
    expect(l.band[1]!.items).toHaveLength(1);
    expect(bracketLayout([...nodes].reverse(), [...edges].reverse(), "c", 1)).toEqual(l);
  });

  it("labels each column with its direction and distance", () => {
    expect(columnHeader("left", 1)).toBe("required directly");
    expect(columnHeader("left", 3)).toBe("required, 3 steps back");
    expect(columnHeader("centre", 0)).toBe("this course");
    expect(columnHeader("right", 2)).toBe("unlocked, 2 steps on");
  });
});
