import { useCallback, type FormEvent } from "react";
import { useSearchParams } from "react-router";

import { api } from "../api";
import { ErrorAlert, Loading } from "../components/Feedback";
import { BracketDrawing } from "../components/BracketDrawing";
import { useApi } from "../hooks";

/**
 * The graph view (the brief: "search for a node, see its neighbourhood
 * rendered, click an edge to see its source"). The node and the search live
 * in the address (?q=&node=&depth=), so the back button works.
 */
export function GraphPage() {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const node = params.get("node") ?? "";
  const depth = Math.min(3, Math.max(1, Number(params.get("depth")) || 1));

  const findNodes = useCallback((signal: AbortSignal) => (q ? api.graphNodes(q, signal) : Promise.resolve(null)), [q]);
  const found = useApi(findNodes);
  const loadNeighbours = useCallback((signal: AbortSignal) => (node ? api.neighbors(node, depth, signal, "bracket") : Promise.resolve(null)), [node, depth]);
  const around = useApi(loadNeighbours);

  const go = (next: { q?: string; node?: string; depth?: number }) => {
    const merged = { q, node, depth: String(depth), ...Object.fromEntries(Object.entries(next).map(([k, v]) => [k, String(v)])) };
    setParams(Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== "")));
  };

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    go({ q: String(new FormData(event.currentTarget).get("q") ?? "").trim(), node: "" });
  }

  return (
    <>
      <h1 className="h3 mb-3">Knowledge graph</h1>
      <form key={q} className="row g-2 mb-3" onSubmit={submit}>
        <div className="col-md-6">
          <input name="q" className="form-control" defaultValue={q} placeholder="CPSC 3700, Data Science, machine learning" aria-label="Find a node" autoFocus />
        </div>
        <div className="col-md-2">
          <select className="form-select" value={depth} aria-label="Hops" onChange={(e) => go({ depth: Number(e.target.value) })}>
            {[1, 2, 3].map((d) => (
              <option key={d} value={d}>
                {d} hop{d > 1 ? "s" : ""}
              </option>
            ))}
          </select>
        </div>
        <div className="col-md-2 d-grid">
          <button type="submit" className="btn btn-primary">
            Find
          </button>
        </div>
      </form>

      <ErrorAlert error={found.error ?? around.error} />
      {found.data && !node && (
        <ul className="list-group mb-3" data-testid="node-results">
          {found.data.items.length === 0 && <li className="list-group-item text-body-secondary">No node matches.</li>}
          {found.data.items.map((n) => (
            <li key={n.id} className="list-group-item list-group-item-action d-flex justify-content-between" role="button" onClick={() => go({ node: n.id })}>
              <span>
                <span className="badge text-bg-light border me-2">{n.type}</span>
                {n.name}
              </span>
              <span className="small text-body-secondary">{n.edges} edges</span>
            </li>
          ))}
        </ul>
      )}
      {node && around.loading && <Loading label="Walking the graph…" />}
      {node && around.data && <BracketDrawing key={`${node}-${depth}`} graph={around.data} centreId={node} depth={depth} onNode={(id) => go({ node: id })} />}
    </>
  );
}
