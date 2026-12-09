import { useState } from "react";

import { layout, TYPE_COLOURS, VIEW } from "../graphLayout";
import type { GraphEdge, Subgraph } from "../types";

/**
 * A subgraph drawn as SVG (no drawing library): nodes in rings around the
 * centre, coloured by type; clicking an edge shows the sentences and source
 * URLs behind it (the brief: "clicking an edge shows its source"). Clicking
 * a node calls onNode, so the Graph page can re-centre on it.
 */
export function GraphDrawing({ graph, centreId, onNode }: { graph: Subgraph; centreId: string; onNode?: (id: string) => void }) {
  const [picked, setPicked] = useState<GraphEdge | null>(null);
  const placed = layout(graph.nodes, centreId);
  const name = (id: string) => placed.get(id)?.node.name ?? id;

  return (
    <div className="row g-3">
      <div className="col-lg-8">
        <svg viewBox={`0 0 ${VIEW.width} ${VIEW.height}`} className="border rounded bg-body-tertiary w-100" role="img" aria-label="Graph drawing">
          {graph.edges.map((edge) => {
            const a = placed.get(edge.src);
            const b = placed.get(edge.dst);
            if (!a || !b) return null;
            const on = picked?.id === edge.id;
            return (
              <g key={edge.id} onClick={() => setPicked(edge)} style={{ cursor: "pointer" }} data-testid="edge">
                <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={on ? "#dc3545" : "#adb5bd"} strokeWidth={on ? 3 : 1.5} />
                {/* A wide clear line on top, so a thin edge is easy to click. */}
                <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="transparent" strokeWidth={12} />
                <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2} fontSize={9} fill="#6c757d" textAnchor="middle">
                  {edge.type}
                </text>
              </g>
            );
          })}
          {[...placed.values()].map(({ node, x, y }) => (
            <g key={node.id} onClick={() => onNode?.(node.id)} style={{ cursor: onNode ? "pointer" : "default" }}>
              <circle cx={x} cy={y} r={node.id === centreId ? 11 : 7} fill={TYPE_COLOURS[node.type] ?? "#000"} />
              <text x={x} y={y - 12} fontSize={10} textAnchor="middle">
                {node.name.length > 28 ? `${node.name.slice(0, 27)}…` : node.name}
              </text>
            </g>
          ))}
        </svg>
        <div className="small d-flex gap-3 mt-1">
          {Object.entries(TYPE_COLOURS).map(([type, colour]) => (
            <span key={type}>
              <span style={{ color: colour }}>●</span> {type}
            </span>
          ))}
        </div>
      </div>
      <div className="col-lg-4 small">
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
          <p className="text-body-secondary">Click an edge to see the sentence and the page it came from.</p>
        )}
      </div>
    </div>
  );
}
