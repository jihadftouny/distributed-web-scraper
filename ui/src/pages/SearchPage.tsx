import { useCallback, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router";

import { api, SEARCH_PER_PAGE } from "../api";
import { ErrorAlert, Loading } from "../components/Feedback";
import { SiteSelect } from "../components/SiteSelect";
import { pageCount, pageWindow } from "../format";
import { useApi } from "../hooks";

/**
 * Keyword search (ADR-012) with a site filter and page numbers (ADR-014).
 * The search lives in the address (?q=&site=&page=), so the back button and
 * a shared link both work.
 */
export function SearchPage() {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const site = params.get("site") ?? "";
  const page = Math.max(1, Number(params.get("page")) || 1);

  const sites = useApi(api.sites);
  const load = useCallback((signal: AbortSignal) => (q ? api.search({ q, site: site || undefined, page }, signal) : Promise.resolve(null)), [q, site, page]);
  const results = useApi(load);

  /** A new search (or another site, or another page) is a new address. */
  function go(next: { q: string; site: string; page: number }) {
    setParams({ ...(next.q && { q: next.q }), ...(next.site && { site: next.site }), ...(next.page > 1 && { page: String(next.page) }) });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const typed = String(new FormData(event.currentTarget).get("q") ?? "").trim();
    go({ q: typed, site, page: 1 });
  }

  const data = results.data;
  const pages = data ? pageCount(data.total, SEARCH_PER_PAGE) : 1;

  return (
    <>
      <h1 className="h3 mb-3">Search</h1>
      {/* key={q}: when the address changes (back button), the box shows that search's words again. */}
      <form key={q} className="row g-2 mb-3" onSubmit={submit}>
        <div className="col-md-6">
          <input name="q" className="form-control" defaultValue={q} placeholder='machine learning, "neural networks", ai -ethics' aria-label="Words to find" autoFocus />
        </div>
        <div className="col-md-4">
          <SiteSelect sites={sites.data?.items ?? []} value={site} onChange={(siteId) => go({ q, site: siteId, page: 1 })} anyLabel="Every site" />
        </div>
        <div className="col-md-2 d-grid">
          <button type="submit" className="btn btn-primary">
            Search
          </button>
        </div>
      </form>

      <ErrorAlert error={results.error} />
      {q && results.loading && <Loading label="Searching…" />}
      {data && (
        <>
          <p className="text-body-secondary small">
            {data.total} result{data.total === 1 ? "" : "s"} for <strong>{data.q}</strong>
            {data.site ? ` on ${data.site}` : ""}
            {data.total > 0 && ` · page ${data.page} of ${pages}`}
          </p>
          <ol className="list-unstyled" start={(data.page - 1) * SEARCH_PER_PAGE + 1}>
            {data.items.map((hit) => (
              <li key={hit.id} className="mb-4">
                <div className="d-flex gap-2 align-items-baseline">
                  <Link to={`/documents/${hit.id}`} className="fs-5">
                    {hit.title}
                  </Link>
                  <span className="badge text-bg-light border">{hit.site}</span>
                </div>
                <div className="small text-success text-break">{hit.url}</div>
                {/* The one place the UI renders HTML from the API: the API escapes
                    the page's text first (snippetHtml in src/api/queries/search.ts),
                    so the only real HTML is the <mark> around each matched word. */}
                <p className="mb-0" dangerouslySetInnerHTML={{ __html: hit.snippet }} />
              </li>
            ))}
          </ol>
          {pages > 1 && (
            <nav aria-label="Result pages">
              <ul className="pagination">
                <li className={`page-item ${data.page === 1 ? "disabled" : ""}`}>
                  <button type="button" className="page-link" onClick={() => go({ q, site, page: data.page - 1 })}>
                    Previous
                  </button>
                </li>
                {pageWindow(data.page, pages).map((number) => (
                  <li key={number} className={`page-item ${number === data.page ? "active" : ""}`}>
                    <button type="button" className="page-link" onClick={() => go({ q, site, page: number })}>
                      {number}
                    </button>
                  </li>
                ))}
                <li className={`page-item ${data.page === pages ? "disabled" : ""}`}>
                  <button type="button" className="page-link" onClick={() => go({ q, site, page: data.page + 1 })}>
                    Next
                  </button>
                </li>
              </ul>
            </nav>
          )}
        </>
      )}
    </>
  );
}
