import type { GraphEdge, GraphNode } from "./types";

/**
 * The Graph page's bracket layout (pure; Jihad's call, Dec 10: "a
 * championship grid", left and right, each in its region).
 *
 *   hop 3   hop 2   hop 1   [CENTRE]   hop 1   hop 2
 *   what the centre requires (left)    what it unlocks (right)
 *   ─────────────────────────────────────────────────
 *   its other links at one hop, grouped by type (the band below)
 *
 * Rules (agreed in chat):
 *   1. Each course appears once per side; shared prerequisites merge (lines
 *      from several courses meet in one box), never drawn twice.
 *   2. A course sits in the column of its shortest distance from the centre.
 *   3. A course on both sides (rare) is drawn once, on the left, marked both.
 *   4. Inside a column, courses sit near the courses they connect to in the
 *      column before (average position), then by name, so merging lines
 *      cross as little as possible; the same input gives the same picture.
 *   5. A column shows at most `cap` courses; the rest are counted ("+N
 *      more") until that column is opened.
 */

export const BRACKET = { width: 900, boxShare: 0.6, rowH: 34, boxH: 24, pad: 24, cap: 10 } as const;

export type Side = "left" | "centre" | "right";

export interface BracketBox {
  node: GraphNode;
  side: Side;
  hop: number;
  /** Also reachable on the other side (drawn once, on the left). */
  both: boolean;
  x: number;
  y: number;
  w: number;
}

export interface BracketColumn {
  key: string;
  side: Side;
  hop: number;
  x: number;
  shown: BracketBox[];
  hidden: number;
}

export interface BandGroup {
  type: string;
  items: { node: GraphNode; edge: GraphEdge }[];
}

export interface BracketLayout {
  columns: BracketColumn[];
  boxes: Map<string, BracketBox>;
  /** REQUIRES edges whose two ends are both on screen. */
  lines: GraphEdge[];
  band: BandGroup[];
  height: number;
  /** Hops actually reached on each side (0 = nothing there). */
  reach: { left: number; right: number };
}

/** Shortest hop count from the centre, following REQUIRES one way. */
function distances(edges: GraphEdge[], centreId: string, forward: boolean, maxHop: number): Map<string, number> {
  const next = new Map<string, string[]>();
  for (const e of edges) {
    if (e.type !== "REQUIRES") continue;
    const [from, to] = forward ? [e.src, e.dst] : [e.dst, e.src];
    next.set(from, [...(next.get(from) ?? []), to]);
  }
  const dist = new Map<string, number>([[centreId, 0]]);
  let frontier = [centreId];
  for (let hop = 1; hop <= maxHop && frontier.length > 0; hop++) {
    const found: string[] = [];
    for (const id of frontier)
      for (const to of next.get(id) ?? []) {
        if (dist.has(to)) continue;
        dist.set(to, hop);
        found.push(to);
      }
    frontier = found;
  }
  dist.delete(centreId);
  return dist;
}

export function bracketLayout(nodes: GraphNode[], edges: GraphEdge[], centreId: string, depth: number, opened: ReadonlySet<string> = new Set(), cap: number = BRACKET.cap): BracketLayout {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const left = distances(edges, centreId, true, depth);
  const right = distances(edges, centreId, false, depth);

  // Columns: left hop k, the centre, right hop k.
  const members = new Map<string, { side: Side; hop: number; ids: string[] }>();
  const colKey = (side: Side, hop: number) => (side === "centre" ? "centre" : `${side}-${hop}`);
  members.set("centre", { side: "centre", hop: 0, ids: [centreId] });
  for (const [id, hop] of left) members.set(colKey("left", hop), { side: "left", hop, ids: [...(members.get(colKey("left", hop))?.ids ?? []), id] });
  for (const [id, hop] of right) {
    if (left.has(id)) continue; // rule 3
    members.set(colKey("right", hop), { side: "right", hop, ids: [...(members.get(colKey("right", hop))?.ids ?? []), id] });
  }

  // Neighbours along REQUIRES, either way, for the ordering (rule 4).
  const touching = new Map<string, string[]>();
  for (const e of edges) {
    if (e.type !== "REQUIRES") continue;
    touching.set(e.src, [...(touching.get(e.src) ?? []), e.dst]);
    touching.set(e.dst, [...(touching.get(e.dst) ?? []), e.src]);
  }
  const nameOf = (id: string) => byId.get(id)?.name ?? id;
  const order = new Map<string, number>([[centreId, 0]]);
  for (const side of ["left", "right"] as const) {
    for (let hop = 1; hop <= depth; hop++) {
      const col = members.get(colKey(side, hop));
      if (!col) continue;
      const inner = hop === 1 ? "centre" : colKey(side, hop - 1);
      const innerIds = new Set(members.get(inner)?.ids ?? []);
      const weight = (id: string) => {
        const at = (touching.get(id) ?? []).filter((n) => innerIds.has(n)).map((n) => order.get(n) ?? 0);
        return at.length > 0 ? at.reduce((a, b) => a + b, 0) / at.length : Number.MAX_SAFE_INTEGER;
      };
      col.ids.sort((a, b) => weight(a) - weight(b) || nameOf(a).localeCompare(nameOf(b)) || a.localeCompare(b));
      col.ids.forEach((id, i) => order.set(id, i));
    }
  }

  // Positions: one column per hop on each side, always the same count for a depth.
  const count = 2 * depth + 1;
  const colW = (BRACKET.width - 2 * BRACKET.pad) / count;
  // Boxes take part of their column; the rest is room for the lines to merge.
  const boxW = Math.min(150, colW * BRACKET.boxShare);
  const xOf = (side: Side, hop: number) => BRACKET.pad + colW * (side === "left" ? depth - hop : side === "right" ? depth + hop : depth) + (colW - boxW) / 2;
  const columns: BracketColumn[] = [];
  const boxes = new Map<string, BracketBox>();
  let rows = 1;
  for (const [key, col] of members) {
    const open = opened.has(key);
    const shownIds = open ? col.ids : col.ids.slice(0, cap);
    const hidden = col.ids.length - shownIds.length;
    rows = Math.max(rows, shownIds.length + (hidden > 0 ? 1 : 0));
    columns.push({ key, side: col.side, hop: col.hop, x: xOf(col.side, col.hop), shown: [], hidden });
    const column = columns[columns.length - 1]!;
    shownIds.forEach((id) => {
      const node = byId.get(id);
      if (!node) return;
      const box: BracketBox = { node, side: col.side, hop: col.hop, both: col.side === "left" && right.has(id), x: column.x, y: 0, w: boxW };
      column.shown.push(box);
      boxes.set(id, box);
    });
  }
  const height = BRACKET.pad * 2 + rows * BRACKET.rowH;
  for (const column of columns) {
    const used = column.shown.length + (column.hidden > 0 ? 1 : 0);
    const top = (height - used * BRACKET.rowH) / 2;
    column.shown.forEach((box, i) => (box.y = top + i * BRACKET.rowH + (BRACKET.rowH - BRACKET.boxH) / 2));
  }
  columns.sort((a, b) => a.x - b.x);

  const lines = edges.filter((e) => e.type === "REQUIRES" && boxes.has(e.src) && boxes.has(e.dst));

  // The band: the centre's other links, one hop, grouped by the other node's type.
  const groups = new Map<string, BandGroup>();
  for (const e of edges) {
    if (e.type === "REQUIRES" || (e.src !== centreId && e.dst !== centreId)) continue;
    const other = byId.get(e.src === centreId ? e.dst : e.src);
    if (!other) continue;
    const group = groups.get(other.type) ?? { type: other.type, items: [] };
    group.items.push({ node: other, edge: e });
    groups.set(other.type, group);
  }
  const typeOrder = ["Program", "Topic", "Department", "Instructor", "Course"];
  const rank = (type: string) => (typeOrder.includes(type) ? typeOrder.indexOf(type) : typeOrder.length);
  const band = [...groups.values()]
    .map((g) => ({ ...g, items: g.items.sort((a, b) => a.node.name.localeCompare(b.node.name)) }))
    .sort((a, b) => rank(a.type) - rank(b.type) || a.type.localeCompare(b.type));

  const reach = { left: Math.max(0, ...left.values()), right: Math.max(0, ...[...right].filter(([id]) => !left.has(id)).map(([, h]) => h)) };
  return { columns, boxes, lines, band, height, reach };
}
