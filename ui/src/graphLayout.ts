import type { GraphNode } from "./types";

/**
 * Where each node of a subgraph is drawn (pure): rings around the centre,
 * one ring per hop. The node the view is about sits in the middle, its
 * neighbours on the first ring, theirs on the second; each ring's nodes are
 * spread evenly, in name order so the picture is the same every time.
 */
export const VIEW = { width: 760, height: 620, ring: 170 } as const;

export interface Placed {
  node: GraphNode;
  x: number;
  y: number;
}

export function layout(nodes: GraphNode[], centreId: string): Map<string, Placed> {
  const placed = new Map<string, Placed>();
  const cx = VIEW.width / 2;
  const cy = VIEW.height / 2;
  const rings = new Map<number, GraphNode[]>();
  for (const node of nodes) {
    const depth = node.id === centreId ? 0 : Math.max(1, node.depth);
    rings.set(depth, [...(rings.get(depth) ?? []), node]);
  }
  for (const [depth, ring] of rings) {
    const sorted = [...ring].sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
    sorted.forEach((node, i) => {
      if (depth === 0) {
        placed.set(node.id, { node, x: cx, y: cy });
        return;
      }
      const angle = (2 * Math.PI * i) / sorted.length - Math.PI / 2 + (depth % 2 === 0 ? Math.PI / sorted.length : 0);
      const radius = Math.min(depth * VIEW.ring, VIEW.height / 2 - 30);
      placed.set(node.id, { node, x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) });
    });
  }
  return placed;
}

/** One colour per node type, so the kinds read at a glance. */
export const TYPE_COLOURS: Record<string, string> = {
  Course: "#0d6efd",
  Instructor: "#198754",
  Department: "#6c757d",
  Program: "#fd7e14",
  Topic: "#6f42c1",
};
