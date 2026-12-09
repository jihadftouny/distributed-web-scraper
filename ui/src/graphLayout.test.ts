import { describe, expect, it } from "vitest";

import { layout, VIEW } from "./graphLayout";
import type { GraphNode } from "./types";

const node = (id: string, depth: number, type = "Course"): GraphNode => ({ id, type, key: id, name: id, props: {}, depth });

describe("the graph view's layout", () => {
  it("puts the node in the middle and its neighbours on a ring around it, the same way every time", () => {
    const nodes = [node("c", 0), node("a", 1), node("b", 1), node("z", 2)];
    const placed = layout(nodes, "c");
    expect(placed.get("c")).toMatchObject({ x: VIEW.width / 2, y: VIEW.height / 2 });
    const distance = (id: string) => Math.hypot(placed.get(id)!.x - VIEW.width / 2, placed.get(id)!.y - VIEW.height / 2);
    expect(distance("a")).toBeCloseTo(VIEW.ring);
    expect(distance("b")).toBeCloseTo(VIEW.ring);
    expect(distance("z")).toBeGreaterThan(distance("a"));
    expect(layout([...nodes].reverse(), "c")).toEqual(placed);
  });
});
