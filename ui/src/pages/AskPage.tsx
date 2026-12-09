import { useState, type FormEvent } from "react";
import { Link } from "react-router";

import { api, messageOf } from "../api";
import { ErrorAlert, Loading } from "../components/Feedback";
import { GraphDrawing } from "../components/GraphDrawing";
import type { AskAnswer, AskMode } from "../types";

/**
 * The Ask page (the brief: "a question box, the answer with numbered
 * citations that open the source URL, and a toggle between RAG and
 * GraphRAG"). The question runs on a worker; the page waits for it.
 * In GraphRAG mode it also shows the facts given to the model and the
 * subgraph the answer used.
 */
export function AskPage() {
  const [mode, setMode] = useState<AskMode>("rag");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<AskAnswer | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = String(new FormData(event.currentTarget).get("question") ?? "").trim();
    if (question.length < 3) return;
    setBusy(true);
    setError(null);
    try {
      setAnswer(await api.ask({ question, mode }));
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const byNumber = new Map(answer?.citations.map((c) => [c.n, c]) ?? []);

  return (
    <>
      <h1 className="h3 mb-3">Ask</h1>
      <form className="mb-3" onSubmit={(e) => void submit(e)}>
        <textarea name="question" className="form-control mb-2" rows={2} placeholder="What must I complete before Yale's CPSC 3700?" aria-label="Your question" autoFocus />
        <div className="d-flex gap-3 align-items-center">
          <div className="btn-group" role="group" aria-label="How to answer">
            {(["rag", "graph"] as const).map((m) => (
              <button key={m} type="button" className={`btn btn-sm ${mode === m ? "btn-dark" : "btn-outline-dark"}`} aria-pressed={mode === m} onClick={() => setMode(m)}>
                {m === "rag" ? "RAG" : "GraphRAG"}
              </button>
            ))}
          </div>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Ask
          </button>
        </div>
      </form>

      <ErrorAlert error={error} />
      {busy && <Loading label="A worker is answering…" />}
      {answer && !busy && (
        <div data-testid="answer">
          <div className={`card mb-3 ${answer.refused ? "border-warning" : ""}`}>
            <div className="card-body">
              {answer.refused && <span className="badge text-bg-warning mb-2">No source for this</span>}
              <p className="mb-0" style={{ whiteSpace: "pre-wrap" }}>
                {/* [n] becomes a link to that source's page. */}
                {answer.answer.split(/(\[\d+\])/).map((part, i) => {
                  const n = /^\[(\d+)\]$/.exec(part)?.[1];
                  const cited = n ? byNumber.get(Number(n)) : undefined;
                  return cited ? (
                    <a key={i} href={cited.url} target="_blank" rel="noreferrer" title={cited.title}>
                      {part}
                    </a>
                  ) : (
                    <span key={i}>{part}</span>
                  );
                })}
              </p>
            </div>
            <div className="card-footer small text-body-secondary">
              {answer.mode === "graph" ? "GraphRAG" : "RAG"} · {(answer.durationMs / 1000).toFixed(1)} s · ${answer.costUsd.toFixed(4)}
            </div>
          </div>

          {answer.citations.length > 0 && (
            <>
              <h2 className="h6">Sources</h2>
              <ol className="small">
                {answer.citations.map((c) => (
                  <li key={c.n} value={c.n} className="mb-2">
                    <a href={c.url} target="_blank" rel="noreferrer">
                      {c.title}
                    </a>
                    <div className="text-body-secondary">“{c.snippet}”</div>
                  </li>
                ))}
              </ol>
            </>
          )}

          {answer.subgraph && answer.subgraph.edges.length > 0 && (
            <>
              <h2 className="h6 mt-3">The subgraph this answer used</h2>
              <GraphDrawing graph={answer.subgraph} centreId={answer.subgraph.seeds[0] ?? answer.subgraph.nodes[0]!.id} />
              <p className="small text-body-secondary">
                {answer.subgraph.nodes.length} nodes, {answer.subgraph.edges.length} edges. Explore any of them on the <Link to="/graph">Graph</Link> page.
              </p>
            </>
          )}
        </div>
      )}
    </>
  );
}
