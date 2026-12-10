import { useState } from "react";

import { BRACKET, bracketLayout, type BracketBox } from "../bracketLayout";
import { TYPE_COLOURS } from "../graphLayout";
import type { GraphEdge, Subgraph } from "../types";

/**
 * The Graph page's drawing (Jihad's call, Dec 10): a bracket instead of a
 * ring. What the course requires spreads out to the left, one column per
 * hop; what it unlocks spreads out to the right; its other links (programs,
 * topics, department, instructors) sit in a band underneath, one hop only.
 * Lines are drawn only between courses, without text; clicking a line or a
 * band item shows the sentence and the page behind it (the brief: "clicking
 * an edge shows its source"); clicking a course re-centres on it.
 */
/** Room under the drawing for the two sides' titles (drawing units). */
const SIDES_H = 40;

/** A thick arrow beside a side's title (drawn, so it is the same weight on every system font). */
function SideArrow({ left = false }: { left?: boolean }) {
  return (
    <svg width="28" height="14" viewBox="0 0 44 22" aria-hidden="true" style={{ transform: left ? "scaleX(-1)" : undefined }}>
      <line x1="2" y1="11" x2="30" y2="11" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
      <polygon points="28,2 42,11 28,20" fill="currentColor" />
    </svg>
  );
}

/** A column's header: how far it is from the course in the middle, and which way. */
export function columnHeader(side: "left" | "centre" | "right", hop: number): string {
  if (side === "centre") return "this course";
  if (side === "left") return hop === 1 ? "required directly" : `required, ${hop} steps back`;
  return hop === 1 ? "unlocked directly" : `unlocked, ${hop} steps on`;
}

export function BracketDrawing({ graph, centreId, depth, onNode }: { graph: Subgraph; centreId: string; depth: number; onNode?: (id: string) => void }) {
  const [picked, setPicked] = useState<GraphEdge | null>(null);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [openedBand, setOpenedBand] = useState<ReadonlySet<string>>(new Set());
  const l = bracketLayout(graph.nodes, graph.edges, centreId, depth, opened);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const name = (id: string) => byId.get(id)?.name ?? id;
  const centre = l.boxes.get(centreId);
  const fit = (box: BracketBox) => {
    const max = Math.max(6, Math.floor(box.w / 7));
    return box.node.name.length > max ? `${box.node.name.slice(0, max - 1)}…` : box.node.name;
  };
  const title = (box: BracketBox) => {
    const t = box.node.props["title"];
    return typeof t === "string" && t !== "" ? `${box.node.name}: ${t}` : box.node.name;
  };
  const BAND_CAP = 12;

  return (
    <div className="row g-3">
      <div className="col-lg-9">
        <div className="position-relative border rounded bg-body-tertiary">
        <svg viewBox={`0 0 ${BRACKET.width} ${l.height + SIDES_H}`} className="w-100 d-block" role="img" aria-label="Graph drawing" data-testid="bracket">
          {l.lines.map((edge) => {
            const a = l.boxes.get(edge.src)!;
            const b = l.boxes.get(edge.dst)!;
            // Join the facing sides of the two boxes with a smooth curve.
            const [from, to] = a.x <= b.x ? [a, b] : [b, a];
            const y1 = from.y + BRACKET.boxH / 2;
            const y2 = to.y + BRACKET.boxH / 2;
            // Neighbouring columns: right side of the inner box to the left side of the outer one. Same column (rare): a loop out to the right.
            const sameColumn = from.x === to.x;
            const x1 = from.x + from.w;
            const x2 = sameColumn ? to.x + to.w : to.x;
            const path = sameColumn ? `M ${x1} ${y1} C ${x1 + 30} ${y1}, ${x2 + 30} ${y2}, ${x2} ${y2}` : `M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`;
            const on = picked?.id === edge.id;
            return (
              <g key={edge.id} onClick={() => setPicked(edge)} style={{ cursor: "pointer" }} data-testid="edge">
                <path d={path} fill="none" stroke={on ? "#dc3545" : "#adb5bd"} strokeWidth={on ? 3 : 1.5} />
                <path d={path} fill="none" stroke="transparent" strokeWidth={12} />
                <title>{`${name(edge.src)} requires ${name(edge.dst)}`}</title>
              </g>
            );
          })}
          {l.columns.map((column) => (
            <g key={column.key}>
              {column.shown[0] && (
                <text x={column.shown[0].x + column.shown[0].w / 2} y={16} fontSize={10} textAnchor="middle" fill="#6c757d" data-testid="column-header">
                  {columnHeader(column.side, column.hop)}
                </text>
              )}
              {column.shown.map((box) => {
                const isCentre = box.node.id === centreId;
                const colour = TYPE_COLOURS[box.node.type] ?? "#6c757d";
                return (
                  <g key={box.node.id} onClick={() => !isCentre && onNode?.(box.node.id)} style={{ cursor: onNode && !isCentre ? "pointer" : "default" }} data-testid="bracket-node">
                    <rect x={box.x} y={box.y} width={box.w} height={BRACKET.boxH} rx={5} fill={isCentre ? colour : "#ffffff"} stroke={colour} strokeWidth={isCentre ? 2 : 1.25} />
                    <text x={box.x + box.w / 2} y={box.y + BRACKET.boxH / 2 + 4} fontSize={11} textAnchor="middle" fill={isCentre ? "#ffffff" : "#212529"} fontWeight={isCentre ? 600 : 400}>
                      {fit(box)}
                      {box.both ? " ↔" : ""}
                    </text>
                    <title>{title(box)}{box.both ? " (also unlocked by the centre course)" : ""}</title>
                  </g>
                );
              })}
              {column.hidden > 0 && column.shown.length > 0 && (
                <g onClick={() => setOpened(new Set([...opened, column.key]))} style={{ cursor: "pointer" }} data-testid="more">
                  <text x={column.shown[0]!.x + column.shown[0]!.w / 2} y={column.shown[column.shown.length - 1]!.y + BRACKET.rowH + BRACKET.boxH / 2 + 4} fontSize={11} textAnchor="middle" fill="#0d6efd">
                    +{column.hidden} more
                  </text>
                </g>
              )}
            </g>
          ))}
        </svg>
        {/* The two sides' titles, inside the frame at the bottom (Jihad, Dec 10). */}
        <div className="row position-absolute bottom-0 start-0 end-0 m-0 pb-2 text-center fw-semibold" style={{ fontSize: "0.95rem" }} data-testid="bracket-sides">
          <div className="col-6 d-flex align-items-center justify-content-center gap-2">
            <SideArrow left />
            <span>What {centre?.node.name ?? "it"} requires{l.reach.left === 0 ? " (nothing found)" : ""}</span>
          </div>
          <div className="col-6 d-flex align-items-center justify-content-center gap-2">
            <span>What it unlocks{l.reach.right === 0 ? " (nothing found)" : ""}</span>
            <SideArrow />
          </div>
        </div>
        </div>
        {l.band.length > 0 && (
          <div className="mt-2 small" data-testid="band">
            {l.band.map((group) => {
              const open = openedBand.has(group.type);
              const items = open ? group.items : group.items.slice(0, BAND_CAP);
              return (
                <div key={group.type} className="mb-1">
                  <span className="fw-semibold me-2" style={{ color: TYPE_COLOURS[group.type] ?? "#6c757d" }}>
                    {group.type} ({group.items.length})
                  </span>
                  {items.map(({ node, edge }) => (
                    <button key={edge.id} type="button" className={`btn btn-sm py-0 px-1 me-1 mb-1 ${picked?.id === edge.id ? "btn-danger" : "btn-outline-secondary"}`} onClick={() => setPicked(edge)} title={`${edge.type}: click to see its source`}>
                      {node.name}
                    </button>
                  ))}
                  {group.items.length > items.length && (
                    <button type="button" className="btn btn-link btn-sm py-0" onClick={() => setOpenedBand(new Set([...openedBand, group.type]))}>
                      +{group.items.length - items.length} more
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <div className="col-lg-3 small">
        {picked ? (
          <div data-testid="edge-sources">
            <div className="fw-semibold mb-1">
              {name(picked.src)} <span className="badge text-bg-secondary">{picked.type}</span> {name(picked.dst)}
            </div>
            {Object.keys(picked.props).length > 0 && <div className="text-body-secondary mb-2">{JSON.stringify(picked.props)}</div>}
            {(picked.sources ?? (picked.evidence ? [{ url: picked.evidence.url, span: picked.evidence.span }] : [])).map((s, i) => (
              <div key={i} className="mb-2">
                <a href={s.url} target="_blank" rel="noreferrer" className="text-break">
                  {s.url}
                </a>
                <div className="text-body-secondary">“{s.span}”</div>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-body-secondary">Click a line, or an item under the drawing, to see the sentence and the page it came from. Click a course to centre on it.</p>
        )}
      </div>
    </div>
  );
}
